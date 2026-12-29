/*!
 * MouseKernel 7.4 enterprise — kernel release 7.4.0-mouse-enterprise
 * Single-file JavaScript runtime for company/enterprise deployment.
 * Runs under strict CSP (script-src 'self', no unsafe-eval): the core
 * contains no dynamic code evaluation, no inline style injection and
 * no external resources. See README.md for the recommended header.
 *
 * Bash/sh-compatible shell, built-in TTY with login, robust VFS with
 * users/groups/permissions, LUKS-style volume encryption and
 * fscrypt-style per-directory encryption (WebCrypto AES-GCM-256 +
 * PBKDF2-HMAC-SHA256), decrypted at login. Not real Linux, not
 * ARM64 emulation, not byte-compatible with real LUKS/fscrypt.
 *
 * Page API keeps the Unionx names:
 *   <script src="mousekernel-enterprise.js" data-mode="tty"></script>
 *   await Unionx.ready;
 *   await Unionx.setup({ username: 'admin', password: '...' });
 *   await Unionx.unlock(password);  await Unionx.lock();
 *   const r = await Unionx.exec('ls -la /home');
 * Config before load: window.UnionxConfig = { mode, root,
 *   enterprise: { requireEncryption, sessionTimeoutSec,
 *                 passwordMinLength, pbkdf2Iterations, quotaBytes } }
 * Custom #!/bin/js commands are disabled in enterprise CSP mode;
 * #!/bin/sh and #!/bin/bash scripts work.
 */
(function (global) {
'use strict';

/* ------------------------------------------------------------------ */
/* Constants                                                          */
/* ------------------------------------------------------------------ */
var VERSION = '7.4.0';
var KERNEL_RELEASE = '7.4.0-mouse-enterprise';
var KERNEL_VERSION = 'MouseKernel version ' + KERNEL_RELEASE +
  ' (mouse@mousekernel) (JavaScript runtime, not Linux) #1 SMP PREEMPT';
var RAM_BYTES = 97 * 1024 * 1024;              /* ~97 MiB, as DopeOS */
var SCREEN_W = 1280, SCREEN_H = 800;
var DEFAULT_CMDLINE = 'console=ttyAMA0 panic=-1 -- exec /bin/sh';
/* /bin: DopeOS set minus doom/dopesay/trainer (removed on request),
 * plus vfs and partition tools kept from UnionX POSIX+ (deliberate
 * deviation from 7.3.10dope, which has no block devices). */
var BIN_PROGRAMS = ['bash','sh','ls','cat','cp','mv','rm','mkdir','rmdir',
  'touch','ln','chmod','chown','stat','file','du','df','head','tail','wc',
  'sort','uniq','cut','tr','tee','grep','sed','awk','find','xargs','diff',
  'cmp','tar','gzip','gunzip','zip','unzip','sha256sum','md5sum','base64',
  'hexdump','od','strings','ps','top','kill','date','env','printenv',
  'which','type','id','whoami','groups','hostname','uname','free','uptime',
  'dmesg','mount','umount','lsblk','blkid','vfs','nano','less','edit',
  'useradd','passwd','sudo','su','auditctl','lastlog','lock','logout',
  'upload','download','get','seq','yes','tac','rev','nl','fold','expand',
  'unexpand','paste','comm','tree','realpath','readlink','mktemp','dd',
  'shred','timeout','clear','tty','logname','basename','dirname','sleep',
  'printf','echo','test','[','true','false','fscrypt','backup','restore',
  'quota','arch','base32','cal','egrep','fgrep','install','join','more',
  'nproc','pwd','sha1sum','sha512sum','split','users','who','zcat',
  'zipinfo'];
var SBIN_PROGRAMS = ['fdisk','parted','mkfs','mkfs.ext4','mkfs.vfat',
  'mkfs.idbfs','fsck','cryptsetup'];
var MOTD = 'MouseKernel 7.4 enterprise (' + KERNEL_RELEASE + ')\n' +
'Authorized use only. All sessions are audited.\n\n';
var RCS = '# mousekernel rcS — almost everything is already done by /init.\n' +
'# No network (CONFIG_NET=n), no modules, no services.\n' +
'export PATH=/bin:/sbin\n';

var scriptEl = (typeof document !== 'undefined' && document.currentScript) || null;
var config = {};
try { config = global.UnionxConfig || {}; } catch (e) { config = {}; }
var MODE = config.mode ||
  (scriptEl && scriptEl.dataset && scriptEl.dataset.mode) || 'headless';
var CMDLINE = config.cmdline ||
  (scriptEl && scriptEl.dataset && scriptEl.dataset.cmdline) || DEFAULT_CMDLINE;
if (config.screen && /^\d+x\d+$/.test(config.screen)) {
  var _sp = config.screen.split('x');
  SCREEN_W = parseInt(_sp[0], 10); SCREEN_H = parseInt(_sp[1], 10);
}
/* Root mode: load-time argument decides whether / is volatile.
 *   UnionxConfig.root = 'persistent' | 'volatile'
 *   UnionxConfig.volatile = true | false
 *   data-root="persistent|volatile" / data-volatile[="true|false"]
 * Default is persistent: the VFS survives the next boot. */
function parseRootMode() {
  function fromRoot(v) {
    if (v == null) return null;
    v = String(v).toLowerCase();
    if (v === 'persistent' || v === 'persist' || v === 'idb') return 'persistent';
    if (v === 'volatile' || v === 'tmpfs' || v === 'initramfs') return 'volatile';
    return null;
  }
  function fromVolatile(v) {
    if (v == null) return null;
    if (v === true || v === '') return 'volatile';
    if (v === false) return 'persistent';
    v = String(v).toLowerCase();
    if (v === 'true' || v === '1' || v === 'yes') return 'volatile';
    if (v === 'false' || v === '0' || v === 'no') return 'persistent';
    return null;
  }
  var ds = (scriptEl && scriptEl.dataset) || {};
  return fromRoot(config.root) || fromVolatile(config.volatile) ||
         fromRoot(ds.root) || fromVolatile(ds.volatile) || 'persistent';
}
var ROOT_MODE = parseRootMode();

var bootTime = Date.now();
var started = false;
var terminal = null;          /* tty object when mode=tty */
var session = null;           /* persistent shell session */
var processes = [];           /* fake process table for ps/top */
var nextPid = 3;
var audioCtx = null;

/* ------------------------------------------------------------------ */
/* Small helpers                                                      */
/* ------------------------------------------------------------------ */
function nowSec() { return (Date.now() - bootTime) / 1000; }
function enc(s) { return new TextEncoder().encode(String(s)); }
function dec(b) {
  if (typeof b === 'string') return b;
  return new TextDecoder('utf-8', { fatal: false }).decode(b);
}
function toBytes(v) {
  if (v == null) return new Uint8Array(0);
  if (typeof v === 'string') return enc(v);
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return enc(String(v));
}
function fmtSize(n) {
  if (n < 1024) return String(n);
  if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, '') + 'K';
  if (n < 1024 * 1048576) return (n / 1048576).toFixed(1).replace(/\.0$/, '') + 'M';
  return (n / (1024 * 1048576)).toFixed(1).replace(/\.0$/, '') + 'G';
}
function sleepMs(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/* ------------------------------------------------------------------ */
/* Dropped-file store (outside the root)                     */
/* IndexedDB in browsers; in-memory fallback elsewhere.               */
/* ------------------------------------------------------------------ */
var dropped = new Map();      /* name -> Uint8Array */
var idb = null;
function idbOpen() {
  return new Promise(function (resolve) {
    if (typeof indexedDB === 'undefined') return resolve(null);
    try {
      var req = indexedDB.open('mousekernel-enterprise', 1);
      req.onupgradeneeded = function () { req.result.createObjectStore('files'); req.result.createObjectStore('meta'); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
    } catch (e) { resolve(null); }
  });
}
function idbLoad() {
  return new Promise(function (resolve) {
    if (!idb) return resolve();
    try {
      var store = idb.transaction('files', 'readonly').objectStore('files');
      var keysReq = store.getAllKeys(), valsReq = store.getAll();
      var done = 0;
      function fin() {
        if (++done < 2) return;
        (keysReq.result || []).forEach(function (k, i) {
          dropped.set(String(k), toBytes(valsReq.result[i]));
        });
        resolve();
      }
      keysReq.onsuccess = fin; valsReq.onsuccess = fin;
      keysReq.onerror = resolve; valsReq.onerror = resolve;
    } catch (e) { resolve(); }
  });
}
function idbPut(name, bytes) {
  if (!idb) return;
  try { idb.transaction('files', 'readwrite').objectStore('files').put(bytes, name); }
  catch (e) { /* persistence is best-effort */ }
}
function idbDelete(name) {
  if (!idb) return;
  try { idb.transaction('files', 'readwrite').objectStore('files').delete(name); }
  catch (e) { /* ignore */ }
}
function storeDropped(name, data) {
  var base = String(name).split('/').pop() || 'file';
  var bytes = toBytes(data);
  dropped.set(base, bytes);
  idbPut(base, bytes);
  return base;
}

function idbMetaGet(key) {
  return new Promise(function (resolve) {
    if (!idb) return resolve(null);
    try {
      var req = idb.transaction('meta', 'readonly').objectStore('meta').get(key);
      req.onsuccess = function () { resolve(req.result == null ? null : req.result); };
      req.onerror = function () { resolve(null); };
    } catch (e) { resolve(null); }
  });
}
function idbMetaPut(key, value) {
  return new Promise(function (resolve) {
    if (!idb) return resolve(false);
    try {
      var tx = idb.transaction('meta', 'readwrite');
      var req = tx.objectStore('meta').put(value, key);
      var done = false;
      function fin(ok) { if (!done) { done = true; resolve(ok); } }
      if (tx) { tx.oncomplete = function () { fin(true); };
                tx.onerror = function () { fin(false); }; }
      req.onsuccess = function () { if (!tx || !('oncomplete' in tx)) fin(true); };
      req.onerror = function () { fin(false); };
      /* Some shims have no transaction completion; do not hang. */
      setTimeout(function () { fin(true); }, 250);
    } catch (e) { resolve(false); }
  });
}

/* ------------------------------------------------------------------ */
/* Persistent root snapshot (IndexedDB meta store, key 'rootfs')      */
/* Persistent mode (default): user files, custom /bin commands and    */
/* /etc edits survive boots. Always regenerated: /proc, /dev, /tmp,   */
/* system programs (/bin,/sbin built-ins, /init), /etc/os-release,    */
/* /etc/vfs.conf. /dropped and mounted partitions persist separately. */
/* Volatile mode: snapshot is neither read nor written.               */
/* ------------------------------------------------------------------ */
var rootSnapshot = null;
var rootSaveTimer = null;
var rootRestoring = false;
var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function bytesToB64(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i += 3) {
    var a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0,
        c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[a >> 2] + B64[((a & 3) << 4) | (b >> 4)] +
      (i + 1 < bytes.length ? B64[((b & 15) << 2) | (c >> 6)] : '=') +
      (i + 2 < bytes.length ? B64[c & 63] : '=');
  }
  return out;
}
function b64ToBytes(s) {
  var clean = String(s).replace(/[^A-Za-z0-9+/]/g, '');
  var out = [];
  for (var i = 0; i < clean.length; i += 4) {
    var a = B64.indexOf(clean[i]), b = B64.indexOf(clean[i + 1] || 'A'),
        c = B64.indexOf(clean[i + 2] || 'A'), d = B64.indexOf(clean[i + 3] || 'A');
    out.push((a << 2) | (b >> 4));
    if (i + 2 < clean.length) out.push(((b & 15) << 4) | (c >> 2));
    if (i + 3 < clean.length) out.push(((c & 3) << 6) | d);
  }
  return new Uint8Array(out);
}
function isSystemPath(p) {
  if (p === '/init' || p === '/etc/os-release' || p === '/etc/vfs.conf') return true;
  if (p.indexOf('/bin/') === 0 && BIN_PROGRAMS.indexOf(p.slice(5)) >= 0) return true;
  if (p.indexOf('/sbin/') === 0 && SBIN_PROGRAMS.indexOf(p.slice(6)) >= 0) return true;
  return false;
}
function isEphemeralPath(p) {
  return p === '/proc' || p.indexOf('/proc/') === 0 ||
         p === '/dev' || p.indexOf('/dev/') === 0 ||
         p === '/tmp' || p.indexOf('/tmp/') === 0 ||
         p === '/dropped' || p.indexOf('/dropped/') === 0 ||
         !!mountResolve(p);
}
function snapshotRoot() {
  var entries = [];
  Array.from(vfs.keys()).sort().forEach(function (p) {
    var n = vfs.get(p);
    if (!n || (n.type !== 'file' && n.type !== 'dir')) return;
    if (isEphemeralPath(p) || isSystemPath(p)) return;
    var e = { path: p, type: n.type, mode: n.mode, mtime: n.mtime };
    if (n.type === 'file') {
      if (typeof n.content === 'string') e.content = n.content;
      else { e.content = bytesToB64(toBytes(n.content)); e.encoding = 'base64'; }
    }
    entries.push(e);
  });
  return { version: VERSION, savedAt: Date.now(), entries: entries };
}
function overlayRootSnapshot() {
  if (ROOT_MODE !== 'persistent' || !rootSnapshot || !rootSnapshot.entries) return;
  rootRestoring = true;
  try {
    rootSnapshot.entries.forEach(function (e) {
      if (!e || !e.path || isEphemeralPath(e.path) || isSystemPath(e.path)) return;
      /* ensure parents */
      var parts = e.path.split('/').filter(Boolean), cur = '';
      for (var i = 0; i < parts.length - 1; i++) {
        cur += '/' + parts[i];
        if (!vfs.get(cur)) vfs.set(cur, node('dir', '', 0o755));
      }
      var content = e.type === 'dir' ? ''
        : (e.encoding === 'base64' ? b64ToBytes(e.content || '') : (e.content || ''));
      var n = node(e.type === 'dir' ? 'dir' : 'file', content,
                   e.mode == null ? undefined : e.mode);
      if (e.mtime) n.mtime = e.mtime;
      vfs.set(e.path, n);
    });
  } finally { rootRestoring = false; }
}
function refreshSystemFiles() {
  function file(p, content, mode) { vfs.set(p, node('file', content, mode)); }
  file('/init',
    '#!/bin/mouse-js\n// mousekernel-enterprise /init: mount proc/devtmpfs/tmpfs,\n' +
    '// encrypted volume, login required.\n', 0o755);
  BIN_PROGRAMS.forEach(function (name) {
    file('/bin/' + name,
      '#!/bin/mouse-js\n// mousekernel program: ' + name +
      '\n// Implemented in JavaScript inside mousekernel.js.\n', 0o755);
  });
  SBIN_PROGRAMS.forEach(function (name) {
    file('/sbin/' + name,
      '#!/bin/mouse-js\n// mousekernel program: ' + name +
      '\n// Implemented in JavaScript inside mousekernel.js.\n', 0o755);
  });
  file('/etc/vfs.conf', vfsConfText());
  file('/etc/os-release',
    'NAME="mousekernel"\nID=mousekernel\nVERSION="' + VERSION + '"\n' +
    'PRETTY_NAME="MouseKernel 7.4 enterprise"\nVERSION_ID="7.4.0"\n');
}
function flushRoot() {
  if (ROOT_MODE !== 'persistent') return Promise.resolve(false);
  if (rootSaveTimer) { clearTimeout(rootSaveTimer); rootSaveTimer = null; }
  rootSnapshot = snapshotRoot();
  return idbMetaPut('rootfs', JSON.stringify(rootSnapshot));
}
function scheduleRootSave() {
  if (ROOT_MODE !== 'persistent' || rootRestoring) return;
  if (rootSaveTimer) clearTimeout(rootSaveTimer);
  rootSaveTimer = setTimeout(function () { rootSaveTimer = null; flushRoot(); }, 120);
}
function loadRootSnapshot() {
  if (ROOT_MODE !== 'persistent') return Promise.resolve();
  return idbMetaGet('rootfs').then(function (raw) {
    if (!raw) return;
    try {
      var parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && Array.isArray(parsed.entries)) rootSnapshot = parsed;
    } catch (e) { /* corrupt snapshot: boot fresh */ }
  });
}
if (typeof global.addEventListener === 'function') {
  try { global.addEventListener('beforeunload', function () { flushRoot(); }); }
  catch (e) { /* ignore */ }
}

/* ------------------------------------------------------------------ */
/* Root filesystem (persistent by default, volatile on request)       */
/* ------------------------------------------------------------------ */
var vfs = new Map();          /* path -> node */
function node(type, content, mode) {
  return { type: type, content: content == null ? '' : content,
           mode: mode == null ? (type === 'dir' ? 0o755 : 0o644) : mode,
           uid: 0, gid: 0, mtime: bootTime };
}
function normPath(p, cwd) {
  p = String(p == null ? '' : p);
  if (p === '~' || p.indexOf('~/') === 0) p = '/' + p.slice(2);
  if (p.charAt(0) !== '/') p = (cwd || '/') + '/' + p;
  var parts = [];
  p.split('/').forEach(function (seg) {
    if (!seg || seg === '.') return;
    if (seg === '..') parts.pop(); else parts.push(seg);
  });
  return '/' + parts.join('/');
}
function parentPath(p) {
  var i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}
function baseName(p) { return p === '/' ? '/' : p.slice(p.lastIndexOf('/') + 1); }

function procContent(name) {
  var up = nowSec();
  switch (name) {
    case 'version': return KERNEL_VERSION + '\n';
    case 'cmdline': return CMDLINE + '\n';
    case 'meminfo': {
      var totalKb = Math.floor(RAM_BYTES / 1024);
      var usedKb = Math.floor(totalKb * 0.22);
      return 'MemTotal:       ' + totalKb + ' kB\n' +
             'MemFree:        ' + (totalKb - usedKb) + ' kB\n' +
             'MemAvailable:   ' + (totalKb - Math.floor(usedKb / 2)) + ' kB\n' +
             'Buffers:               0 kB\nCached:                0 kB\n' +
             'SwapTotal:             0 kB\nSwapFree:              0 kB\n';
    }
    case 'cpuinfo':
      return 'processor\t: 0\nmodel name\t: MouseKernel virtual CPU (JavaScript)\n' +
             'BogoMIPS\t: 100.00\nFeatures\t: fp asimd evtstrm\n' +
             'CPU implementer\t: 0x4d\nCPU architecture: 8\n';
    case 'uptime': return up.toFixed(2) + ' ' + (up * 0.9).toFixed(2) + '\n';
    case 'loadavg': return '0.00 0.00 0.00 1/' + processes.length + ' ' + nextPid + '\n';
    case 'mounts': return mountsText();
    case 'partitions': return partitionsText();
    case 'filesystems': return 'nodev\trootfs\nnodev\tproc\nnodev\tdevtmpfs\nnodev\ttmpfs\n\text4\n\tvfat\n\tidbfs\n';
    default: return null;
  }
}
var PROC_FILES = ['version','cmdline','meminfo','cpuinfo','uptime','loadavg',
                  'mounts','filesystems','partitions'];
var DEV_FILES = ['console','tty1','ttyAMA0','null','zero','fb0','random','urandom'];

function buildRoot() {
  vfs = new Map();
  bootTime = Date.now();
  nextPid = 3;
  processes = [
    { pid: 1, ppid: 0, name: 'init', start: 0 },
    { pid: 2, ppid: 1, name: 'sh', start: 0 }
  ];
  function dir(p) { vfs.set(p, node('dir', '', 0o755)); }
  function file(p, content, mode) { vfs.set(p, node('file', content, mode)); }
  dir('/');
  ['/bin','/sbin','/mnt','/etc','/etc/init.d','/proc','/proc/self','/dev','/dev/input',
   '/dev/snd','/tmp','/dropped'].forEach(dir);
  vfs.get('/tmp').mode = 0o1777;
  file('/init',
    '#!/bin/mouse-js\n// mousekernel-enterprise /init: mount proc/devtmpfs/tmpfs,\n' +
    '// encrypted volume, login required.\n', 0o755);
  BIN_PROGRAMS.forEach(function (name) {
    file('/bin/' + name,
      '#!/bin/mouse-js\n// mousekernel program: ' + name +
      '\n// Implemented in JavaScript inside mousekernel.js.\n', 0o755);
  });
  SBIN_PROGRAMS.forEach(function (name) {
    file('/sbin/' + name,
      '#!/bin/mouse-js\n// mousekernel program: ' + name +
      '\n// Implemented in JavaScript inside mousekernel.js.\n', 0o755);
  });
  file('/etc/vfs.conf', vfsConfText());
  file('/etc/motd', MOTD);
  file('/etc/init.d/rcS', RCS);
  file('/etc/os-release',
    'NAME="mousekernel"\nID=mousekernel\nVERSION="' + VERSION + '"\n' +
    'PRETTY_NAME="MouseKernel 7.4 enterprise"\nVERSION_ID="7.4.0"\n');
  file('/etc/hostname', 'mousekernel\n');
  PROC_FILES.forEach(function (n) { vfs.set('/proc/' + n, node('proc', n, 0o444)); });
  DEV_FILES.forEach(function (n) { vfs.set('/dev/' + n, node('dev', n, 0o666)); });
  vfs.set('/dev/input/event0', node('dev', 'input/event0', 0o660));
  vfs.set('/dev/input/event1', node('dev', 'input/event1', 0o660));
  vfs.set('/dev/snd/pcmC0D0p', node('dev', 'snd/pcmC0D0p', 0o660));
  vfs.set('/dev/snd/controlC0', node('dev', 'snd/controlC0', 0o660));
}

function vfsStat(path, cwd) {
  var p = normPath(path, cwd);
  var _m = mountResolve(p);
  if (_m) return mountStat(_m, p);
  if (p === '/dropped' || p.indexOf('/dropped/') === 0) {
    if (p === '/dropped') return { path: p, type: 'dir', size: 0, mode: 0o755, uid: 0, gid: 0, mtime: bootTime };
    var dn = p.slice('/dropped/'.length);
    if (dropped.has(dn)) return { path: p, type: 'file', size: dropped.get(dn).length, mode: 0o644, uid: 0, gid: 0, mtime: bootTime };
    return null;
  }
  if (p.indexOf('/proc/self/') === 0) {
    var sn = p.slice('/proc/self/'.length);
    if (sn === 'cmdline') return { path: p, type: 'file', size: 3, mode: 0o444, uid: 0, gid: 0, mtime: bootTime };
    if (sn === 'status') return { path: p, type: 'file', size: 64, mode: 0o444, uid: 0, gid: 0, mtime: bootTime };
    return null;
  }
  var n = vfs.get(p);
  if (!n) return null;
  var size = 0;
  if (n.type === 'file') size = toBytes(n.content).length;
  else if (n.type === 'proc') size = (procContent(n.content) || '').length;
  return { path: p, type: n.type === 'proc' || n.type === 'dev' ? 'file' : n.type,
           size: size, mode: n.mode, uid: n.uid, gid: n.gid, mtime: n.mtime,
           rawType: n.type };
}
function vfsList(path, cwd) {
  var p = normPath(path, cwd);
  var _m = mountResolve(p);
  if (_m) return mountList(_m);
  var st = vfsStat(p);
  if (!st || st.type !== 'dir') return null;
  if (p === '/dropped') return Array.from(dropped.keys()).sort();
  if (p === '/proc/self') return ['cmdline', 'status'];
  var prefix = p === '/' ? '/' : p + '/';
  var out = [];
  vfs.forEach(function (_n, key) {
    if (key === p || key.indexOf(prefix) !== 0) return;
    var rest = key.slice(prefix.length);
    if (rest && rest.indexOf('/') < 0) out.push(rest);
  });
  return out.sort();
}
function vfsRead(path, cwd) {          /* -> Uint8Array or null */
  var p = normPath(path, cwd);
  var _m = mountResolve(p);
  if (_m) return mountRead(_m);
  if (p.indexOf('/dropped/') === 0) {
    var dn = p.slice('/dropped/'.length);
    return dropped.has(dn) ? dropped.get(dn) : null;
  }
  if (p === '/proc/self/cmdline') return enc('sh\0');
  if (p === '/proc/self/status') return enc('Name:\tsh\nPid:\t2\nPPid:\t1\nUid:\t0\t0\t0\t0\n');
  var n = vfs.get(p);
  if (!n) return null;
  if (n.type === 'dir') return null;
  if (n.type === 'proc') return enc(procContent(n.content) || '');
  if (n.type === 'dev') {
    if (n.content === 'zero') return new Uint8Array(4096);
    if (n.content === 'random' || n.content === 'urandom') {
      var b = new Uint8Array(256);
      for (var i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
      return b;
    }
    return new Uint8Array(0);          /* null/console/tty/fb0: EOF */
  }
  return toBytes(n.content);
}
function vfsWrite(path, data, cwd, append) {
  var p = normPath(path, cwd);
  var _m = mountResolve(p);
  if (_m) return mountWrite(_m, data, append);
  if (p.indexOf('/dropped/') === 0) {
    storeDropped(p.slice('/dropped/'.length), data);
    return true;
  }
  var n = vfs.get(p);
  if (n && (n.type === 'dev')) {
    if (n.content === 'console' || n.content === 'tty1' || n.content === 'ttyAMA0') {
      if (terminal) terminal.write(dec(toBytes(data)));
    }
    return true;                       /* null/zero/fb0 sink */
  }
  if (n && (n.type === 'proc' || n.type === 'dir')) return false;
  if (p.indexOf('/proc/') === 0 || p.indexOf('/dev/') === 0) return false;
  var parent = vfsStat(parentPath(p));
  if (!parent || parent.type !== 'dir') return false;
  var bytes = toBytes(data);
  if (n && append) bytes = toBytes(dec(toBytes(n.content)) + dec(bytes));
  /* keep text as text when it round-trips, else bytes */
  var text = dec(bytes);
  var content = (enc(text).length === bytes.length) ? text : bytes;
  if (n) { n.content = content; n.mtime = Date.now(); }
  else vfs.set(p, node('file', content, 0o644));
  scheduleRootSave();
  return true;
}
function vfsMkdir(path, cwd) {
  var p = normPath(path, cwd);
  var _m = mountResolve(p);
  if (_m) return mountMkdir(_m);
  if (vfsStat(p)) return false;
  var parent = vfsStat(parentPath(p));
  if (!parent || parent.type !== 'dir') return false;
  vfs.set(p, node('dir', '', 0o755));
  scheduleRootSave();
  return true;
}
function vfsRemove(path, cwd, recursive) {
  var p = normPath(path, cwd);
  var _m = mountResolve(p);
  if (_m && _m.rel !== '/') return mountRemove(_m, recursive);
  if (p === '/' || p === '/bin' || p === '/proc' || p === '/dev') return false;
  if (p.indexOf('/dropped/') === 0) {
    var dn = p.slice('/dropped/'.length);
    if (!dropped.has(dn)) return false;
    dropped.delete(dn); idbDelete(dn); return true;
  }
  var st = vfsStat(p);
  if (!st) return false;
  if (st.type === 'dir') {
    var kids = vfsList(p) || [];
    if (kids.length && !recursive) return false;
    kids.forEach(function (k) { vfsRemove(p + '/' + k, '/', true); });
  }
  var removed = vfs.delete(p);
  if (removed) scheduleRootSave();
  return removed;
}

/* ------------------------------------------------------------------ */
/* Shell: tokenizer / parser / executor                               */
/* Dope Shell surface: pipes, loops, variables, redirection,          */
/* multiline. External programs are only the 20 in /bin; the rest    */
/* below are shell builtins (documented in README/help).              */
/* ------------------------------------------------------------------ */
function tokenize(src) {
  var toks = [], i = 0, n = src.length;
  function isOpStart(c) { return '|&;()<>'.indexOf(c) >= 0; }
  while (i < n) {
    var c = src[i];
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '#') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '\n') { toks.push({ t: 'op', v: '\n' }); i++; continue; }
    if (src.substr(i, 3) === '2>&1') { toks.push({ t: 'op', v: '2>&1' }); i += 3; continue; }
    if (src.substr(i, 2) === '2>' && src[i + 2] !== '&') {
      if (src.substr(i, 3) === '2>>') { toks.push({ t: 'op', v: '2>>' }); i += 3; }
      else { toks.push({ t: 'op', v: '2>' }); i += 2; }
      continue;
    }
    var two = src.substr(i, 2);
    if (['&&','||','>>',';;','>&','<&'].indexOf(two) >= 0) {
      toks.push({ t: 'op', v: two }); i += 2; continue;
    }
    if (isOpStart(c)) { toks.push({ t: 'op', v: c }); i++; continue; }
    /* a word: segments with expansion flags */
    var segs = [], cur = '', expand = true, glob = false;
    function flush() { if (cur) { segs.push({ text: cur, expand: expand }); cur = ''; } }
    while (i < n) {
      c = src[i];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || isOpStart(c)) break;
      if (c === "'") {
        flush(); expand = false; i++;
        while (i < n && src[i] !== "'") cur += src[i++];
        i++; flush(); expand = true; continue;
      }
      if (c === '"') {
        flush(); expand = true; i++;
        while (i < n && src[i] !== '"') {
          if (src[i] === '\\' && i + 1 < n && '"\\$`'.indexOf(src[i + 1]) >= 0) { cur += src[i + 1]; i += 2; }
          else cur += src[i++];
        }
        i++; flush(); continue;
      }
      if (c === '\\' && i + 1 < n) {
        if (src[i + 1] === '\n') { i += 2; continue; }
        flush(); segs.push({ text: src[i + 1], expand: false }); i += 2; continue;
      }
      if (c === '*' || c === '?') glob = true;
      cur += c; i++;
    }
    flush();
    if (!segs.length) segs.push({ text: '', expand: false });
    toks.push({ t: 'word', segs: segs, glob: glob,
                raw: segs.map(function (s) { return s.text; }).join('') });
  }
  toks.push({ t: 'eof', v: '' });
  return toks;
}
function isComplete(src) {
  /* heuristic for tty PS2 continuation */
  var depth = 0, i, c, q = null;
  for (i = 0; i < src.length; i++) {
    c = src[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === "'" || c === '"') q = c;
    else if (c === '(' || c === '{') depth++;
    else if (c === ')' || c === '}') depth--;
  }
  if (q || depth > 0) return false;
  var trimmed = src.replace(/\s+$/, '');
  if (/(\||&&|\|\||\\)$/.test(trimmed)) return false;
  var words = trimmed.split(/[\s;]+/);
  var opens = 0, closes = 0;
  words.forEach(function (w) {
    if (['if','for','while','until','case'].indexOf(w) >= 0) opens++;
    if (['fi','done','esac'].indexOf(w) >= 0) closes++;
  });
  return opens <= closes;
}

function Parser(toks) { this.toks = toks; this.i = 0; }
Parser.prototype.peek = function () { return this.toks[this.i]; };
Parser.prototype.next = function () { return this.toks[this.i++]; };
Parser.prototype.isOp = function (v) { var t = this.peek(); return t.t === 'op' && t.v === v; };
Parser.prototype.isWord = function (v) { var t = this.peek(); return t.t === 'word' && t.raw === v; };
Parser.prototype.skipSep = function () {
  while (this.isOp(';') || this.isOp('\n')) this.next();
};
Parser.prototype.parseList = function (stopWords) {
  var stmts = [];
  this.skipSep();
  while (this.peek().t !== 'eof') {
    var t = this.peek();
    if (t.t === 'word' && stopWords && stopWords.indexOf(t.raw) >= 0) break;
    if (t.t === 'op' && (t.v === ')' || t.v === ';;')) break;
    stmts.push(this.parseAndOr());
    if (this.isOp('&')) { stmts[stmts.length - 1].background = true; this.next(); }
    this.skipSep();
  }
  return { kind: 'list', stmts: stmts };
};
Parser.prototype.parseAndOr = function () {
  var left = this.parsePipeline();
  while (this.isOp('&&') || this.isOp('||')) {
    var op = this.next().v;
    this.skipSep();
    left = { kind: 'andor', op: op, left: left, right: this.parsePipeline() };
  }
  return left;
};
Parser.prototype.parsePipeline = function () {
  var negate = false;
  if (this.isWord('!')) { this.next(); negate = true; }
  var cmds = [this.parseCommand()];
  while (this.isOp('|')) { this.next(); this.skipSep(); cmds.push(this.parseCommand()); }
  return { kind: 'pipeline', cmds: cmds, negate: negate };
};
Parser.prototype.parseCommand = function () {
  var t = this.peek();
  if (t.t === 'word') {
    if (t.raw === 'if') return this.parseIf();
    if (t.raw === 'for') return this.parseFor();
    if (t.raw === 'while' || t.raw === 'until') return this.parseWhile();
    if (t.raw === 'case') return this.parseCase();
    if (t.raw === '{') {
      this.next();
      var body = this.parseList(['}']);
      if (this.isWord('}')) this.next();
      return { kind: 'group', body: body, redirects: this.parseRedirects() };
    }
  }
  if (this.isOp('(')) {
    this.next();
    var sub = this.parseList([]);
    if (this.isOp(')')) this.next();
    return { kind: 'subshell', body: sub, redirects: this.parseRedirects() };
  }
  var words = [], redirects = [];
  while (true) {
    t = this.peek();
    if (t.t === 'word') { words.push(this.next()); continue; }
    if (t.t === 'op' && ['>','>>','<','2>','2>>','2>&1','>&'].indexOf(t.v) >= 0) {
      var op = this.next().v;
      if (op === '2>&1') { redirects.push({ op: op }); continue; }
      var target = this.next();
      redirects.push({ op: op, target: target });
      continue;
    }
    break;
  }
  /* function definition: name ( ) { ...; } */
  if (words.length === 1 && this.isOp('(')) {
    var save = this.i;
    this.next();
    if (this.isOp(')')) {
      this.next(); this.skipSep();
      var fnBody = this.parseCommand();
      return { kind: 'funcdef', name: words[0].raw, body: fnBody };
    }
    this.i = save;
  }
  return { kind: 'simple', words: words, redirects: redirects };
};
Parser.prototype.parseRedirects = function () {
  var redirects = [];
  while (this.peek().t === 'op' &&
         ['>','>>','<','2>','2>>','2>&1'].indexOf(this.peek().v) >= 0) {
    var op = this.next().v;
    if (op === '2>&1') redirects.push({ op: op });
    else redirects.push({ op: op, target: this.next() });
  }
  return redirects;
};
Parser.prototype.parseIf = function () {
  this.next();                                   /* if */
  var branches = [];
  var cond = this.parseList(['then']);
  if (this.isWord('then')) this.next();
  branches.push({ cond: cond, body: this.parseList(['elif','else','fi']) });
  while (this.isWord('elif')) {
    this.next();
    var c = this.parseList(['then']);
    if (this.isWord('then')) this.next();
    branches.push({ cond: c, body: this.parseList(['elif','else','fi']) });
  }
  var elseBody = null;
  if (this.isWord('else')) { this.next(); elseBody = this.parseList(['fi']); }
  if (this.isWord('fi')) this.next();
  return { kind: 'if', branches: branches, elseBody: elseBody,
           redirects: this.parseRedirects() };
};
Parser.prototype.parseFor = function () {
  this.next();                                   /* for */
  var varTok = this.next();
  var words = null;
  this.skipSep();
  if (this.isWord('in')) {
    this.next(); words = [];
    while (this.peek().t === 'word' && !this.isWord('do')) words.push(this.next());
  }
  this.skipSep();
  if (this.isWord('do')) this.next();
  var body = this.parseList(['done']);
  if (this.isWord('done')) this.next();
  return { kind: 'for', varName: varTok ? varTok.raw : 'i', words: words,
           body: body, redirects: this.parseRedirects() };
};
Parser.prototype.parseWhile = function () {
  var until = this.next().raw === 'until';
  var cond = this.parseList(['do']);
  if (this.isWord('do')) this.next();
  var body = this.parseList(['done']);
  if (this.isWord('done')) this.next();
  return { kind: 'while', until: until, cond: cond, body: body,
           redirects: this.parseRedirects() };
};
Parser.prototype.parseCase = function () {
  this.next();                                   /* case */
  var word = this.next();
  this.skipSep();
  if (this.isWord('in')) this.next();
  this.skipSep();
  var arms = [];
  while (!this.isWord('esac') && this.peek().t !== 'eof') {
    if (this.isOp('(')) this.next();
    var pats = [];
    while (this.peek().t === 'word') {
      pats.push(this.next().raw);
      if (this.isOp('|')) { this.next(); continue; }
      break;
    }
    if (this.isOp(')')) this.next();
    var body = this.parseList(['esac']);
    arms.push({ pats: pats, body: body });
    if (this.isOp(';;')) this.next();
    this.skipSep();
  }
  if (this.isWord('esac')) this.next();
  return { kind: 'case', word: word, arms: arms, redirects: this.parseRedirects() };
};

function newSession() {
  return {
    vars: { PATH: '/bin:/sbin', HOME: '/', USER: 'root', LOGNAME: 'root',
            SHELL: '/bin/sh', TERM: 'linux', HOSTNAME: 'mousekernel',
            PWD: '/', OLDPWD: '', IFS: ' \t\n' },
    cwd: '/', lastCode: 0, functions: {}, positional: [],
    aliases: {}, umask: 0o022, exited: false
  };
}

function expandWord(tok, sess) {
  var out = '';
  tok.segs.forEach(function (seg) {
    if (!seg.expand) { out += seg.text; return; }
    out += seg.text.replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*|[0-9?#@$*\-])/g,
      function (_m, braced, plain) {
        var name = braced || plain;
        if (name === '?') return String(sess.lastCode);
        if (name === '#') return String(sess.positional.length);
        if (name === '$') return '2';
        if (name === '@' || name === '*') return sess.positional.join(' ');
        if (/^[0-9]$/.test(name)) {
          return name === '0' ? 'sh' : (sess.positional[+name - 1] || '');
        }
        var dm = name.match(/^([A-Za-z_][A-Za-z0-9_]*)(:-|:=|:\+|-|\+)(.*)$/);
        if (dm) {
          var val = sess.vars[dm[1]];
          var set = val !== undefined && val !== '';
          if (dm[2] === ':-' || dm[2] === '-') return set ? val : dm[3];
          if (dm[2] === ':=') { if (!set) sess.vars[dm[1]] = dm[3]; return sess.vars[dm[1]]; }
          return set ? dm[3] : '';
        }
        return sess.vars[name] == null ? '' : String(sess.vars[name]);
      });
  });
  return out;
}
function expandWords(toks, sess) {
  var out = [];
  toks.forEach(function (tok) {
    var v = expandWord(tok, sess);
    if (tok.glob && /[*?]/.test(v)) {
      var matches = globMatch(v, sess.cwd);
      if (matches.length) { out.push.apply(out, matches); return; }
    }
    out.push(v);
  });
  return out;
}
function globMatch(pattern, cwd) {
  var p = normPath(pattern, cwd);
  var dir = parentPath(p), base = baseName(p);
  var re = new RegExp('^' + base.split('').map(function (ch) {
    if (ch === '*') return '.*';
    if (ch === '?') return '.';
    return escRe(ch);
  }).join('') + '$');
  var names = vfsList(dir) || [];
  return names.filter(function (n) { return re.test(n) && n.charAt(0) !== '.'; })
    .map(function (n) { return (dir === '/' ? '' : dir) + '/' + n; })
    .map(function (full) {
      /* present relative if pattern was relative */
      if (pattern.charAt(0) !== '/') {
        var rel = full.replace(/^\//, '');
        var cwdPrefix = cwd === '/' ? '' : cwd.replace(/^\//, '') + '/';
        if (rel.indexOf(cwdPrefix) === 0) rel = rel.slice(cwdPrefix.length);
        return rel;
      }
      return full;
    });
}

var FlowSignal = function (type, code) { this.type = type; this.code = code || 0; };

async function execList(list, sess, io) {
  var code = sess.lastCode;
  for (var i = 0; i < list.stmts.length; i++) {
    var stmt = list.stmts[i];
    if (stmt.background) {
      var bgIo = { stdin: '', write: io.write, writeErr: io.writeErr, tty: io.tty };
      execNode(stmt, sess, bgIo).catch(function () {});
      io.write('[' + (nextPid) + '] background\n');
      code = 0;
    } else {
      code = await execNode(stmt, sess, io);
    }
    sess.lastCode = code;
    if (sess.exited) break;
  }
  return code;
}
async function execNode(node, sess, io) {
  switch (node.kind) {
    case 'list': return execList(node, sess, io);
    case 'andor': {
      var c = await execNode(node.left, sess, io);
      sess.lastCode = c;
      if ((node.op === '&&' && c === 0) || (node.op === '||' && c !== 0)) {
        return execNode(node.right, sess, io);
      }
      return c;
    }
    case 'pipeline': return execPipeline(node, sess, io);
    case 'group': return withRedirects(node, sess, io, function (io2) {
      return execList(node.body, sess, io2);
    });
    case 'subshell': return withRedirects(node, sess, io, function (io2) {
      var child = JSON.parse(JSON.stringify({ vars: sess.vars, cwd: sess.cwd }));
      var sub = newSession();
      sub.vars = child.vars; sub.cwd = child.cwd;
      sub.functions = sess.functions; sub.positional = sess.positional;
      sub.lastCode = sess.lastCode;
      return execList(node.body, sub, io2);
    });
    case 'funcdef':
      sess.functions[node.name] = node.body;
      return 0;
    case 'if': return withRedirects(node, sess, io, async function (io2) {
      for (var i = 0; i < node.branches.length; i++) {
        var c = await execList(node.branches[i].cond, sess, io2);
        sess.lastCode = c;
        if (c === 0) return execList(node.branches[i].body, sess, io2);
      }
      if (node.elseBody) return execList(node.elseBody, sess, io2);
      return 0;
    });
    case 'for': return withRedirects(node, sess, io, async function (io2) {
      var items = node.words ? expandWords(node.words, sess) : sess.positional.slice();
      var code = 0;
      for (var i = 0; i < items.length; i++) {
        sess.vars[node.varName] = items[i];
        try { code = await execList(node.body, sess, io2); }
        catch (e) {
          if (e instanceof FlowSignal && e.type === 'break') break;
          if (e instanceof FlowSignal && e.type === 'continue') continue;
          throw e;
        }
        sess.lastCode = code;
      }
      return code;
    });
    case 'while': return withRedirects(node, sess, io, async function (io2) {
      var code = 0, guard = 0;
      while (guard++ < 100000) {
        var c = await execList(node.cond, sess, io2);
        sess.lastCode = c;
        var go = node.until ? c !== 0 : c === 0;
        if (!go) break;
        try { code = await execList(node.body, sess, io2); }
        catch (e) {
          if (e instanceof FlowSignal && e.type === 'break') break;
          if (e instanceof FlowSignal && e.type === 'continue') continue;
          throw e;
        }
        sess.lastCode = code;
      }
      return code;
    });
    case 'case': return withRedirects(node, sess, io, async function (io2) {
      var val = node.word ? expandWord(node.word, sess) : '';
      for (var i = 0; i < node.arms.length; i++) {
        var arm = node.arms[i];
        var hit = arm.pats.some(function (pat) {
          var re = new RegExp('^' + pat.split('').map(function (ch) {
            if (ch === '*') return '.*';
            if (ch === '?') return '.';
            return escRe(ch);
          }).join('') + '$');
          return re.test(val);
        });
        if (hit) return execList(arm.body, sess, io2);
      }
      return 0;
    });
    default: return 0;
  }
}
async function withRedirects(node, sess, io, fn) {
  if (!node.redirects || !node.redirects.length) return fn(io);
  var r = applyRedirects(node.redirects, sess, io);
  if (r.error) { io.writeErr(r.error + '\n'); return 1; }
  var code = await fn(r.io);
  r.finish();
  return code;
}
function applyRedirects(redirects, sess, io) {
  var outBuf = null, errBuf = null, stdin = io.stdin, mergeErr = false;
  var outTarget = null, errTarget = null;
  for (var i = 0; i < redirects.length; i++) {
    var r = redirects[i];
    if (r.op === '2>&1') { mergeErr = true; continue; }
    var target = r.target ? expandWord(r.target, sess) : '';
    if (r.op === '<') {
      var data = vfsRead(target, sess.cwd);
      if (data == null) return { error: 'sh: ' + target + ': No such file or directory' };
      stdin = dec(data);
    } else if (r.op === '>' || r.op === '>>') {
      outTarget = { path: target, append: r.op === '>>' }; outBuf = '';
    } else if (r.op === '2>' || r.op === '2>>') {
      errTarget = { path: target, append: r.op === '2>>' }; errBuf = '';
    }
  }
  var io2 = {
    stdin: stdin, tty: io.tty,
    write: function (s) { if (outBuf != null) outBuf += s; else io.write(s); },
    writeErr: function (s) {
      if (mergeErr) io2.write(s);
      else if (errBuf != null) errBuf += s;
      else io.writeErr(s);
    }
  };
  return { io: io2, finish: function () {
    if (outTarget) vfsWrite(outTarget.path, outBuf, sess.cwd, outTarget.append);
    if (errTarget) vfsWrite(errTarget.path, errBuf, sess.cwd, errTarget.append);
  } };
}
async function execPipeline(node, sess, io) {
  var stdin = io.stdin || '';
  var code = 0;
  for (var i = 0; i < node.cmds.length; i++) {
    var last = i === node.cmds.length - 1;
    var captured = '';
    var cmdIo = {
      stdin: stdin, tty: last ? io.tty : false,
      write: last ? io.write : function (s) { captured += s; },
      writeErr: io.writeErr
    };
    code = await execCommand(node.cmds[i], sess, cmdIo);
    sess.lastCode = code;
    stdin = captured;
  }
  return node.negate ? (code === 0 ? 1 : 0) : code;
}
async function execCommand(cmd, sess, io) {
  if (cmd.kind !== 'simple') return execNode(cmd, sess, io);
  var r = applyRedirects(cmd.redirects, sess, io);
  if (r.error) { io.writeErr(r.error + '\n'); return 1; }
  var code;
  try { code = await runSimple(cmd.words, sess, r.io); }
  finally { r.finish(); }
  return code;
}
/* ---- #!/bin/js custom commands ---- */
function findInPath(name, sess) {
  var dirs = String(sess.vars.PATH || '/bin:/sbin').split(':').filter(Boolean);
  for (var i = 0; i < dirs.length; i++) {
    var p = normPath(dirs[i] + '/' + name, sess.cwd);
    var st = vfsStat(p);
    if (st && st.type === 'file') return p;
  }
  return null;
}
function jsCommandSource(path) {
  var data = vfsRead(path);
  if (data == null) return null;
  var text = dec(data);
  var nl = text.indexOf('\n');
  var first = (nl < 0 ? text : text.slice(0, nl)).replace(/\r$/, '');
  if (!/^#!\s*\/bin\/js(\s.*)?$/.test(first)) return null;
  return nl < 0 ? '' : text.slice(nl + 1);
}
function ctxFs(sess) {
  function need(path) {
    var data = vfsRead(path, sess.cwd);
    if (data == null) throw new Error('ENOENT: ' + path);
    return data;
  }
  return {
    readText: function (path) { return dec(need(path)); },
    readFile: function (path) { return need(path); },
    writeText: function (path, text) {
      if (!vfsWrite(path, String(text), sess.cwd)) throw new Error('cannot write: ' + path);
      return true;
    },
    writeFile: function (path, data) {
      if (!vfsWrite(path, data, sess.cwd)) throw new Error('cannot write: ' + path);
      return true;
    },
    appendText: function (path, text) {
      if (!vfsWrite(path, String(text), sess.cwd, true)) throw new Error('cannot write: ' + path);
      return true;
    },
    exists: function (path) { return !!vfsStat(path, sess.cwd); },
    list: function (path) {
      var names = vfsList(path || sess.cwd, sess.cwd);
      if (!names) throw new Error('ENOTDIR: ' + path);
      return names;
    },
    stat: function (path) {
      var st = vfsStat(path, sess.cwd);
      if (!st) throw new Error('ENOENT: ' + path);
      return st;
    },
    mkdir: function (path) {
      if (!vfsMkdir(path, sess.cwd)) throw new Error('cannot mkdir: ' + path);
      return true;
    },
    rm: function (path, opts) {
      if (!vfsRemove(path, sess.cwd, !!(opts && opts.recursive))) {
        throw new Error('cannot remove: ' + path);
      }
      return true;
    }
  };
}
async function runJsCommand(path, argv, sess, io) {
  var src = jsCommandSource(path);
  if (src == null) return null;              /* not a #!/bin/js file */
  io.writeErr(baseName(path) + ': #!/bin/js commands are disabled in ' +
    'enterprise CSP mode (dynamic code evaluation is not permitted). ' +
    'Use a #!/bin/bash script instead.\n');
  return 126;
}
async function runSimple(wordToks, sess, io) {
  if (!wordToks.length) return 0;
  var argv = expandWords(wordToks, sess);
  /* leading assignments */
  var assigns = [];
  while (argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]) &&
         wordToks[assigns.length] &&
         /^[A-Za-z_][A-Za-z0-9_]*=/.test(wordToks[assigns.length].raw)) {
    assigns.push(argv.shift());
  }
  if (!argv.length) {
    assigns.forEach(function (a) {
      var i = a.indexOf('=');
      sess.vars[a.slice(0, i)] = a.slice(i + 1);
    });
    return 0;
  }
  var name = argv[0];
  if (sess.aliases[name]) {
    var aliasArgv = sess.aliases[name].split(/\s+/).concat(argv.slice(1));
    argv = aliasArgv; name = argv[0];
  }
  var savedVars = {};
  assigns.forEach(function (a) {
    var i = a.indexOf('='), k = a.slice(0, i);
    savedVars[k] = sess.vars[k];
    sess.vars[k] = a.slice(i + 1);
  });
  try {
    if (sess.functions[name]) {
      var savedPos = sess.positional;
      sess.positional = argv.slice(1);
      try {
        return await execCommand(sess.functions[name], sess, io);
      } catch (e) {
        if (e instanceof FlowSignal && e.type === 'return') return e.code;
        throw e;
      } finally { sess.positional = savedPos; }
    }
    if (BUILTINS[name]) return await BUILTINS[name](argv.slice(1), sess, io);
    /* external: system programs in /bin,/sbin (PATH) and executable
     * #!/bin/js custom commands found via PATH or by path. */
    var progName = null, jsPath = null;
    if (name.indexOf('/') >= 0) {
      var p = normPath(name, sess.cwd);
      var st = vfsStat(p);
      if (!st) { io.writeErr('sh: ' + name + ': No such file or directory\n'); return 127; }
      if (st.type === 'dir') { io.writeErr('sh: ' + name + ': Is a directory\n'); return 126; }
      if (jsCommandSource(p) != null) {
        if (!(st.mode & 0o111)) {
          io.writeErr('sh: ' + name + ': Permission denied (chmod +x ' + name + ')\n');
          return 126;
        }
        jsPath = p;
      } else if ((p.indexOf('/bin/') === 0 || p.indexOf('/sbin/') === 0) &&
                 PROGRAMS[baseName(p)] && isSystemPath(p)) {
        progName = baseName(p);
      } else {
        io.writeErr('sh: ' + name + ': Exec format error ' +
          '(mousekernel runs no ELF; only #!/bin/bash scripts)\n');
        return 126;
      }
    } else {
      var found = findInPath(name, sess);
      if (found && jsCommandSource(found) != null) {
        var fst = vfsStat(found);
        if (!(fst.mode & 0o111)) {
          io.writeErr('sh: ' + name + ': Permission denied (chmod +x ' + found + ')\n');
          return 126;
        }
        jsPath = found;
      } else if (PROGRAMS[name] && isSystemPath(found || ('/bin/' + name))) {
        progName = name;
      } else if (found) {
        io.writeErr('sh: ' + name + ': Exec format error ' +
          '(mousekernel runs no ELF; only #!/bin/bash scripts)\n');
        return 126;
      } else if (PROGRAMS[name]) {
        progName = name;
      }
    }
    if (jsPath) return await runJsCommand(jsPath, argv, sess, io);
    if (!progName) {
      io.writeErr('sh: ' + name + ': not found\n');
      return 127;
    }
    var proc = { pid: nextPid++, ppid: 2, name: progName, start: nowSec() };
    processes.push(proc);
    try {
      return await PROGRAMS[progName](argv.slice(1), sess, io);
    } catch (e) {
      if (e instanceof FlowSignal) throw e;
      io.writeErr(progName + ': ' + (e && e.message ? e.message : e) + '\n');
      return 1;
    } finally {
      processes = processes.filter(function (x) { return x !== proc; });
    }
  } finally {
    Object.keys(savedVars).forEach(function (k) {
      if (savedVars[k] === undefined) delete sess.vars[k];
      else sess.vars[k] = savedVars[k];
    });
  }
}
async function runShell(src, sess, io) {
  var ast = new Parser(tokenize(src)).parseList([]);
  return execList(ast, sess, io);
}

/* ------------------------------------------------------------------ */
/* Shell builtins (not /bin programs)                                 */
/* ------------------------------------------------------------------ */
function linesOf(s) {
  if (!s) return [];
  var a = String(s).split('\n');
  if (a.length && a[a.length - 1] === '') a.pop();
  return a;
}
function readArgFiles(args, sess, io, prog) {
  /* returns [{name, text}] or null on error */
  if (!args.length) return [{ name: '-', text: io.stdin || '' }];
  var out = [];
  for (var i = 0; i < args.length; i++) {
    if (args[i] === '-') { out.push({ name: '-', text: io.stdin || '' }); continue; }
    var data = vfsRead(args[i], sess.cwd);
    if (data == null) {
      io.writeErr(prog + ': ' + args[i] + ': No such file or directory\n');
      return null;
    }
    out.push({ name: args[i], text: dec(data) });
  }
  return out;
}
var HELP_TEXT =
'cd <folder>        go there\n' +
'clear              empty the screen\n' +
'help               this\n' +
'ip                 network interfaces, see `ip help`\n' +
'<program> [word]   start a program, such as ls, cat or grep\n' +
'\n' +
'nano <file>        edit a file: Ctrl+O saves, Ctrl+X exits\n' +
'hexdump -C <file>  its bytes\n' +
'top                processes and memory\n' +
'upload [dir]       pick browser file(s) into the VFS; download <file> saves one out\n' +
'#!/bin/bash        executable shell scripts run as commands\n' +
'vfs status         partition size; `vfs expand 2G` grows it (df shows it)\n' +
'lsblk, fdisk -l, parted print: partition tools (kept from UnionX)\n' +
'\n' +
'Pipes, loops, variables and the rest are those of every `sh`. `sh <file>` runs a script.\n' +
'Programs in /bin: ' + BIN_PROGRAMS.join(' ') + '\n';

var BUILTINS = {
  ':': function () { return 0; },
  'true': function () { return 0; },
  'false': function () { return 1; },
  'echo': function (args, sess, io) {
    var nl = true, i = 0;
    while (i < args.length && /^-[neE]+$/.test(args[i])) {
      if (args[i].indexOf('n') >= 0) nl = false;
      i++;
    }
    io.write(args.slice(i).join(' ') + (nl ? '\n' : ''));
    return 0;
  },
  'printf': function (args, sess, io) {
    if (!args.length) return 0;
    var fmt = args[0], rest = args.slice(1), idx = 0;
    var out = fmt.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\\\/g, '\\');
    out = out.replace(/%([sdif%])/g, function (_m, t) {
      if (t === '%') return '%';
      var v = rest[idx++] == null ? '' : rest[idx - 1];
      if (t === 'd' || t === 'i') return String(parseInt(v, 10) || 0);
      if (t === 'f') return (parseFloat(v) || 0).toFixed(6);
      return String(v);
    });
    io.write(out);
    return 0;
  },
  'pwd': function (args, sess, io) { io.write(sess.cwd + '\n'); return 0; },
  'cd': function (args, sess, io) {
    var target = args[0] || sess.vars.HOME || '/';
    if (target === '-') target = sess.vars.OLDPWD || '/';
    var p = normPath(target, sess.cwd);
    var st = vfsStat(p);
    if (!st) { io.writeErr('sh: cd: ' + target + ': No such file or directory\n'); return 1; }
    if (st.type !== 'dir') { io.writeErr('sh: cd: ' + target + ': Not a directory\n'); return 1; }
    sess.vars.OLDPWD = sess.cwd;
    sess.cwd = p; sess.vars.PWD = p;
    return 0;
  },
  'export': function (args, sess, io) {
    if (!args.length) {
      Object.keys(sess.vars).sort().forEach(function (k) {
        io.write('export ' + k + "='" + sess.vars[k] + "'\n");
      });
      return 0;
    }
    args.forEach(function (a) {
      var i = a.indexOf('=');
      if (i > 0) sess.vars[a.slice(0, i)] = a.slice(i + 1);
    });
    return 0;
  },
  'unset': function (args, sess) {
    args.forEach(function (a) { delete sess.vars[a]; delete sess.functions[a]; });
    return 0;
  },
  'set': function (args, sess, io) {
    if (!args.length) {
      Object.keys(sess.vars).sort().forEach(function (k) {
        io.write(k + '=' + sess.vars[k] + '\n');
      });
      return 0;
    }
    if (args[0] === '--') sess.positional = args.slice(1);
    return 0;
  },
  'shift': function (args, sess) {
    var n = parseInt(args[0] || '1', 10) || 0;
    sess.positional = sess.positional.slice(n);
    return 0;
  },
  'local': function (args, sess) {
    args.forEach(function (a) {
      var i = a.indexOf('=');
      if (i > 0) sess.vars[a.slice(0, i)] = a.slice(i + 1);
    });
    return 0;
  },
  'return': function (args, sess) {
    throw new FlowSignal('return', args.length ? parseInt(args[0], 10) || 0 : sess.lastCode);
  },
  'break': function () { throw new FlowSignal('break'); },
  'continue': function () { throw new FlowSignal('continue'); },
  'exit': function (args, sess) {
    sess.exited = true;
    return args.length ? parseInt(args[0], 10) || 0 : sess.lastCode;
  },
  'exec': async function (args, sess, io) {
    if (!args.length) return 0;
    var code = await runSimple(args.map(function (a) {
      return { segs: [{ text: a, expand: false }], raw: a, glob: false };
    }), sess, io);
    sess.exited = true;
    return code;
  },
  'eval': function (args, sess, io) { return runShell(args.join(' '), sess, io); },
  '.': async function (args, sess, io) {
    var data = args[0] ? vfsRead(args[0], sess.cwd) : null;
    if (data == null) { io.writeErr('sh: .: ' + (args[0] || '') + ': No such file\n'); return 1; }
    return runShell(dec(data), sess, io);
  },
  'source': function (args, sess, io) { return BUILTINS['.'](args, sess, io); },
  'trap': function () { return 0; },
  'umask': function (args, sess, io) {
    if (args.length) sess.umask = parseInt(args[0], 8) || 0;
    else io.write('0' + sess.umask.toString(8) + '\n');
    return 0;
  },
  'alias': function (args, sess, io) {
    if (!args.length) {
      Object.keys(sess.aliases).forEach(function (k) {
        io.write("alias " + k + "='" + sess.aliases[k] + "'\n");
      });
      return 0;
    }
    args.forEach(function (a) {
      var i = a.indexOf('=');
      if (i > 0) sess.aliases[a.slice(0, i)] = a.slice(i + 1);
    });
    return 0;
  },
  'unalias': function (args, sess) {
    args.forEach(function (a) { delete sess.aliases[a]; });
    return 0;
  },
  'type': function (args, sess, io) {
    var code = 0;
    args.forEach(function (a) {
      if (sess.functions[a]) io.write(a + ' is a shell function\n');
      else if (BUILTINS[a]) io.write(a + ' is a shell builtin\n');
      else if (findInPath(a, sess)) io.write(a + ' is ' + findInPath(a, sess) + '\n');
      else if (PROGRAMS[a]) io.write(a + ' is ' + (SBIN_PROGRAMS.indexOf(a)>=0?'/sbin/':'/bin/') + a + '\n');
      else { io.writeErr('sh: type: ' + a + ': not found\n'); code = 1; }
    });
    return code;
  },
  'command': function (args, sess, io) {
    if (args[0] === '-v') return BUILTINS.type(args.slice(1), sess, io);
    return runSimple(args.map(function (a) {
      return { segs: [{ text: a, expand: false }], raw: a, glob: false };
    }), sess, io);
  },
  'which': function (args, sess, io) {
    var code = 0;
    args.forEach(function (a) {
      var found = findInPath(a, sess);
      if (found) io.write(found + '\n');
      else if (PROGRAMS[a]) io.write((SBIN_PROGRAMS.indexOf(a)>=0?'/sbin/':'/bin/') + a + '\n');
      else code = 1;
    });
    return code;
  },
  'help': function (args, sess, io) { io.write(HELP_TEXT); return 0; },
  'clear': function (args, sess, io) {
    if (terminal && io.tty) terminal.clear();
    else io.write('\x1b[2J\x1b[H');
    return 0;
  },
  'ip': function (args, sess, io) {
    io.writeErr('ip: no network: this kernel was built without networking ' +
      '(CONFIG_NET=n). There are no interfaces, not even lo.\n');
    return 1;
  },
  'test': function (args, sess) { return evalTest(args, sess) ? 0 : 1; },
  '[': function (args, sess) {
    if (args[args.length - 1] === ']') args = args.slice(0, -1);
    return evalTest(args, sess) ? 0 : 1;
  },
  'read': function (args, sess, io) {
    var name = args.filter(function (a) { return a[0] !== '-'; })[0] || 'REPLY';
    var input = io.stdin || '';
    if (!input) return 1;
    var nl = input.indexOf('\n');
    sess.vars[name] = nl >= 0 ? input.slice(0, nl) : input;
    return 0;
  },
  'getopts': function () { return 1; },
  'uname': function (args, sess, io) {
    var flags = args.join(' ');
    if (/a/.test(flags) && args.some(function (a) { return a[0] === '-'; })) {
      io.write('MouseKernel mousekernel ' + KERNEL_RELEASE +
        ' #1 SMP PREEMPT js\n');
    } else if (args.indexOf('-r') >= 0) io.write(KERNEL_RELEASE + '\n');
    else if (args.indexOf('-v') >= 0) io.write('#1 SMP PREEMPT\n');
    else if (args.indexOf('-m') >= 0) io.write('js\n');
    else if (args.indexOf('-n') >= 0) io.write('mousekernel\n');
    else if (args.indexOf('-o') >= 0) io.write('MouseKernel\n');
    else io.write('MouseKernel\n');
    return 0;
  },
  'hostname': function (args, sess, io) { io.write('mousekernel\n'); return 0; },
  'whoami': function (args, sess, io) { io.write('root\n'); return 0; },
  'id': function (args, sess, io) {
    io.write('uid=0(root) gid=0(root) groups=0(root)\n'); return 0;
  },
  'env': function (args, sess, io) {
    Object.keys(sess.vars).sort().forEach(function (k) {
      io.write(k + '=' + sess.vars[k] + '\n');
    });
    return 0;
  },
  'printenv': function (args, sess, io) {
    if (!args.length) return BUILTINS.env(args, sess, io);
    var v = sess.vars[args[0]];
    if (v == null) return 1;
    io.write(v + '\n'); return 0;
  },
  'date': function (args, sess, io) { io.write(new Date().toString() + '\n'); return 0; },
  'sleep': async function (args) {
    var s = parseFloat(args[0] || '0') || 0;
    await sleepMs(Math.min(s, 3600) * 1000);
    return 0;
  },
  'ps': function (args, sess, io) {
    io.write('  PID TTY          TIME CMD\n');
    processes.forEach(function (p) {
      io.write(String(p.pid).padStart(5) + ' ttyAMA0  00:00:00 ' + p.name + '\n');
    });
    return 0;
  },
  'kill': function (args, sess, io) {
    io.writeErr('kill: only the shell and its children exist here\n');
    return args.length ? 0 : 1;
  },
  'jobs': function () { return 0; },
  'fg': function () { return 0; },
  'bg': function () { return 0; },
  'wait': function () { return 0; },
  'free': function (args, sess, io) {
    var totalKb = Math.floor(RAM_BYTES / 1024);
    var used = Math.floor(totalKb * 0.22);
    io.write('               total        used        free      shared  buff/cache   available\n');
    io.write('Mem:          ' + totalKb + '       ' + used + '       ' +
      (totalKb - used) + '           0           0       ' +
      (totalKb - Math.floor(used / 2)) + '\n');
    io.write('Swap:              0           0           0\n');
    return 0;
  },
  'dmesg': function (args, sess, io) { io.write(bootLog()); return 0; },
  'reboot': async function (args, sess, io) {
    await reboot();
    return 0;
  },
  'poweroff': function (args, sess, io) {
    io.write('mousekernel: poweroff is closing the tab.\n');
    sess.exited = true;
    return 0;
  },
  'halt': function (args, sess, io) { return BUILTINS.poweroff(args, sess, io); },
  /* file-manipulation builtins (Dope Shell carries these in sh) */
  'touch': function (args, sess, io) {
    var code = 0;
    args.filter(function (a) { return a[0] !== '-'; }).forEach(function (a) {
      var p = normPath(a, sess.cwd);
      var n = vfs.get(p);
      if (n) n.mtime = Date.now();
      else if (!vfsWrite(a, '', sess.cwd)) {
        io.writeErr('touch: cannot touch ' + a + '\n'); code = 1;
      }
    });
    return code;
  },
  'mkdir': function (args, sess, io) {
    var parents = args.indexOf('-p') >= 0, code = 0;
    args.filter(function (a) { return a[0] !== '-'; }).forEach(function (a) {
      if (parents) {
        var p = normPath(a, sess.cwd), cur = '';
        p.split('/').filter(Boolean).forEach(function (seg) {
          cur += '/' + seg;
          if (!vfsStat(cur)) vfsMkdir(cur, '/');
        });
      } else if (!vfsMkdir(a, sess.cwd)) {
        io.writeErr('mkdir: cannot create directory ' + a + '\n'); code = 1;
      }
    });
    return code;
  },
  'rmdir': function (args, sess, io) {
    var code = 0;
    args.forEach(function (a) {
      if (!vfsRemove(a, sess.cwd, false)) {
        io.writeErr('rmdir: failed to remove ' + a + '\n'); code = 1;
      }
    });
    return code;
  },
  'rm': function (args, sess, io) {
    var recursive = args.some(function (a) { return /^-[rf]+$/.test(a) && a.indexOf('r') >= 0; });
    var force = args.some(function (a) { return /^-[rf]+$/.test(a) && a.indexOf('f') >= 0; });
    var code = 0;
    args.filter(function (a) { return a[0] !== '-'; }).forEach(function (a) {
      if (!vfsRemove(a, sess.cwd, recursive)) {
        if (!force) { io.writeErr('rm: cannot remove ' + a + '\n'); code = 1; }
      }
    });
    return code;
  },
  'cp': function (args, sess, io) {
    var plain = args.filter(function (a) { return a[0] !== '-'; });
    if (plain.length < 2) { io.writeErr('cp: missing operand\n'); return 1; }
    var dest = plain[plain.length - 1], code = 0;
    plain.slice(0, -1).forEach(function (src) {
      var data = vfsRead(src, sess.cwd);
      if (data == null) { io.writeErr('cp: ' + src + ': No such file\n'); code = 1; return; }
      var target = dest;
      var dst = vfsStat(dest, sess.cwd);
      if (dst && dst.type === 'dir') target = normPath(dest, sess.cwd) + '/' + baseName(normPath(src, sess.cwd));
      if (!vfsWrite(target, data, sess.cwd)) code = 1;
    });
    return code;
  },
  'mv': function (args, sess, io) {
    var plain = args.filter(function (a) { return a[0] !== '-'; });
    if (plain.length < 2) { io.writeErr('mv: missing operand\n'); return 1; }
    var code = BUILTINS.cp(args, sess, io);
    if (code === 0) {
      plain.slice(0, -1).forEach(function (src) { vfsRemove(src, sess.cwd, true); });
    }
    return code;
  },
  'chmod': function (args, sess, io) {
    /* chmod 755 file | chmod +x file | chmod a+x file | chmod -x file */
    var plain = args.slice();
    if (plain.length < 2) { io.writeErr('usage: chmod <mode|+x|-x> <file...>\n'); return 1; }
    var spec = plain[0], code = 0;
    plain.slice(1).forEach(function (a) {
      var p = normPath(a, sess.cwd);
      var n = vfs.get(p);
      if (!n) { io.writeErr('chmod: ' + a + ': No such file\n'); code = 1; return; }
      if (/^[0-7]{3,4}$/.test(spec)) n.mode = parseInt(spec, 8);
      else {
        var m = spec.match(/^([ugoa]*)([+-])([rwx]+)$/);
        if (!m) { io.writeErr('chmod: invalid mode: ' + spec + '\n'); code = 1; return; }
        var bits = 0;
        if (m[3].indexOf('r') >= 0) bits |= 0o444;
        if (m[3].indexOf('w') >= 0) bits |= 0o222;
        if (m[3].indexOf('x') >= 0) bits |= 0o111;
        if (m[1] && m[1].indexOf('a') < 0) {
          var mask = 0;
          if (m[1].indexOf('u') >= 0) mask |= 0o700;
          if (m[1].indexOf('g') >= 0) mask |= 0o070;
          if (m[1].indexOf('o') >= 0) mask |= 0o007;
          bits &= mask;
        }
        n.mode = m[2] === '+' ? (n.mode | bits) : (n.mode & ~bits);
      }
      n.mtime = Date.now();
    });
    if (!code) scheduleRootSave();
    return code;
  },
  'ln': function (args, sess, io) {
    io.writeErr('ln: links are not in this trimmed filesystem\n');
    return 1;
  },
  'stat': function (args, sess, io) {
    var code = 0;
    args.filter(function (a) { return a[0] !== '-'; }).forEach(function (a) {
      var st = vfsStat(a, sess.cwd);
      if (!st) { io.writeErr('stat: ' + a + ': No such file\n'); code = 1; return; }
      io.write('  File: ' + st.path + '\n  Size: ' + st.size +
        '\tBlocks: 0\t' + st.type + '\nAccess: (0' + st.mode.toString(8) +
        ')  Uid: (0/root)   Gid: (0/root)\n');
    });
    return code;
  },
  'basename': function (args, sess, io) {
    io.write(baseName(normPath(args[0] || '', sess.cwd)) + '\n'); return 0;
  },
  'dirname': function (args, sess, io) {
    io.write(parentPath(normPath(args[0] || '', sess.cwd)) + '\n'); return 0;
  },
  /* text-filter builtins */
  'grep': function (args, sess, io) {
    var flags = '', i = 0;
    while (i < args.length && args[i][0] === '-' && args[i] !== '-') flags += args[i++].slice(1);
    var pattern = args[i++];
    if (pattern == null) { io.writeErr('usage: grep [-ivnc] pattern [file...]\n'); return 2; }
    var files = readArgFiles(args.slice(i), sess, io, 'grep');
    if (!files) return 2;
    var re;
    try { re = new RegExp(pattern, flags.indexOf('i') >= 0 ? 'i' : ''); }
    catch (e) { re = new RegExp(escRe(pattern)); }
    var found = false;
    files.forEach(function (f) {
      var count = 0;
      linesOf(f.text).forEach(function (line, ln) {
        var hit = re.test(line);
        if (flags.indexOf('v') >= 0) hit = !hit;
        if (hit) {
          found = true; count++;
          if (flags.indexOf('c') < 0) {
            io.write((files.length > 1 ? f.name + ':' : '') +
              (flags.indexOf('n') >= 0 ? (ln + 1) + ':' : '') + line + '\n');
          }
        }
      });
      if (flags.indexOf('c') >= 0) {
        io.write((files.length > 1 ? f.name + ':' : '') + count + '\n');
      }
    });
    return found ? 0 : 1;
  },
  'sed': function (args, sess, io) {
    var quiet = false, script = null, files = [];
    for (var i = 0; i < args.length; i++) {
      if (args[i] === '-n') quiet = true;
      else if (args[i] === '-e') script = args[++i];
      else if (script == null) script = args[i];
      else files.push(args[i]);
    }
    if (!script) { io.writeErr('usage: sed [-n] script [file...]\n'); return 2; }
    var input = readArgFiles(files, sess, io, 'sed');
    if (!input) return 2;
    var m = script.match(/^s(.)((?:\\.|(?!\1).)*)\1((?:\\.|(?!\1).)*)\1([gp]*)$/);
    input.forEach(function (f) {
      linesOf(f.text).forEach(function (line) {
        var out = line, print = !quiet;
        if (m) {
          var re = new RegExp(m[2], m[4].indexOf('g') >= 0 ? 'g' : '');
          out = line.replace(re, m[3].replace(/\\([0-9])/g, '$$$1'));
          if (m[4].indexOf('p') >= 0 && out !== line) print = true;
        } else if (/^\d+d$/.test(script)) {
          print = false;
        } else if (/^\d+p$/.test(script)) {
          print = true;
        }
        if (print) io.write(out + '\n');
      });
    });
    return 0;
  },
  'head': function (args, sess, io) { return headTail(args, sess, io, true); },
  'tail': function (args, sess, io) { return headTail(args, sess, io, false); },
  'wc': function (args, sess, io) {
    var flags = args.filter(function (a) { return a[0] === '-'; }).join('');
    var files = readArgFiles(args.filter(function (a) { return a[0] !== '-'; }), sess, io, 'wc');
    if (!files) return 1;
    files.forEach(function (f) {
      var l = linesOf(f.text).length;
      var w = f.text.trim() ? f.text.trim().split(/\s+/).length : 0;
      var c = enc(f.text).length;
      var parts = [];
      if (!flags || flags.indexOf('l') >= 0) parts.push(l);
      if (!flags || flags.indexOf('w') >= 0) parts.push(w);
      if (!flags || flags.indexOf('c') >= 0) parts.push(c);
      io.write(parts.join(' ') + (f.name !== '-' ? ' ' + f.name : '') + '\n');
    });
    return 0;
  },
  'sort': function (args, sess, io) {
    var flags = args.filter(function (a) { return a[0] === '-'; }).join('');
    var files = readArgFiles(args.filter(function (a) { return a[0] !== '-'; }), sess, io, 'sort');
    if (!files) return 1;
    var all = [];
    files.forEach(function (f) { all.push.apply(all, linesOf(f.text)); });
    all.sort(function (a, b) {
      return flags.indexOf('n') >= 0 ? (parseFloat(a) || 0) - (parseFloat(b) || 0)
                                     : (a < b ? -1 : a > b ? 1 : 0);
    });
    if (flags.indexOf('r') >= 0) all.reverse();
    if (flags.indexOf('u') >= 0) all = all.filter(function (v, i) { return all.indexOf(v) === i; });
    all.forEach(function (l) { io.write(l + '\n'); });
    return 0;
  },
  'uniq': function (args, sess, io) {
    var files = readArgFiles(args.filter(function (a) { return a[0] !== '-'; }), sess, io, 'uniq');
    if (!files) return 1;
    var prev = null;
    files.forEach(function (f) {
      linesOf(f.text).forEach(function (l) {
        if (l !== prev) io.write(l + '\n');
        prev = l;
      });
    });
    return 0;
  },
  'cut': function (args, sess, io) {
    var delim = '\t', fields = null, chars = null, rest = [];
    for (var i = 0; i < args.length; i++) {
      if (args[i] === '-d') delim = args[++i];
      else if (args[i].indexOf('-d') === 0) delim = args[i].slice(2);
      else if (args[i] === '-f') fields = args[++i];
      else if (args[i].indexOf('-f') === 0) fields = args[i].slice(2);
      else if (args[i] === '-c') chars = args[++i];
      else if (args[i].indexOf('-c') === 0) chars = args[i].slice(2);
      else rest.push(args[i]);
    }
    var files = readArgFiles(rest, sess, io, 'cut');
    if (!files) return 1;
    function pick(spec, arr) {
      var out = [];
      String(spec).split(',').forEach(function (part) {
        var m = part.match(/^(\d+)-(\d+)$/);
        if (m) { for (var k = +m[1]; k <= +m[2]; k++) if (arr[k - 1] != null) out.push(arr[k - 1]); }
        else if (arr[+part - 1] != null) out.push(arr[+part - 1]);
      });
      return out;
    }
    files.forEach(function (f) {
      linesOf(f.text).forEach(function (line) {
        if (chars) io.write(pick(chars, line.split('')).join('') + '\n');
        else io.write(pick(fields || '1', line.split(delim)).join(delim) + '\n');
      });
    });
    return 0;
  },
  'tr': function (args, sess, io) {
    var del = args.indexOf('-d') >= 0;
    var plain = args.filter(function (a) { return a[0] !== '-'; });
    function expandSet(s) {
      var out = [];
      s = String(s || '').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
      for (var i = 0; i < s.length; i++) {
        if (s[i + 1] === '-' && s[i + 2]) {
          for (var c = s.charCodeAt(i); c <= s.charCodeAt(i + 2); c++) out.push(String.fromCharCode(c));
          i += 2;
        } else out.push(s[i]);
      }
      return out;
    }
    var from = expandSet(plain[0]), to = expandSet(plain[1]);
    var input = io.stdin || '';
    var out = '';
    for (var i = 0; i < input.length; i++) {
      var idx = from.indexOf(input[i]);
      if (idx < 0) out += input[i];
      else if (!del) out += to[Math.min(idx, to.length - 1)] || '';
    }
    io.write(out);
    return 0;
  }
};
function headTail(args, sess, io, isHead) {
  var n = 10, rest = [];
  for (var i = 0; i < args.length; i++) {
    if (args[i] === '-n') n = parseInt(args[++i], 10) || 10;
    else if (/^-\d+$/.test(args[i])) n = parseInt(args[i].slice(1), 10);
    else if (args[i].indexOf('-n') === 0) n = parseInt(args[i].slice(2), 10) || 10;
    else rest.push(args[i]);
  }
  var files = readArgFiles(rest, sess, io, isHead ? 'head' : 'tail');
  if (!files) return 1;
  files.forEach(function (f) {
    var ls = linesOf(f.text);
    (isHead ? ls.slice(0, n) : ls.slice(-n)).forEach(function (l) { io.write(l + '\n'); });
  });
  return 0;
}
function evalTest(args, sess) {
  if (!args.length) return false;
  if (args[0] === '!') return !evalTest(args.slice(1), sess);
  if (args.length === 1) return args[0] !== '';
  if (args.length === 2) {
    var st = vfsStat(args[1], sess.cwd);
    switch (args[0]) {
      case '-e': return !!st;
      case '-f': return !!st && st.type === 'file';
      case '-d': return !!st && st.type === 'dir';
      case '-s': return !!st && st.size > 0;
      case '-r': case '-w': case '-x': return !!st;
      case '-z': return args[1] === '';
      case '-n': return args[1] !== '';
      default: return false;
    }
  }
  if (args.length === 3) {
    var a = args[0], op = args[1], b = args[2];
    switch (op) {
      case '=': case '==': return a === b;
      case '!=': return a !== b;
      case '-eq': return (+a) === (+b);
      case '-ne': return (+a) !== (+b);
      case '-lt': return (+a) < (+b);
      case '-le': return (+a) <= (+b);
      case '-gt': return (+a) > (+b);
      case '-ge': return (+a) >= (+b);
      case '-a': return evalTest([a], sess) && evalTest([b], sess);
      case '-o': return evalTest([a], sess) || evalTest([b], sess);
      default: return false;
    }
  }
  /* a -a b / a -o b chains, left to right */
  var ai = args.indexOf('-a'), oi = args.indexOf('-o');
  if (ai > 0) return evalTest(args.slice(0, ai), sess) && evalTest(args.slice(ai + 1), sess);
  if (oi > 0) return evalTest(args.slice(0, oi), sess) || evalTest(args.slice(oi + 1), sess);
  return false;
}

/* ------------------------------------------------------------------ */
/* Block / partition subsystem (kept from UnionX POSIX+ on request;   */
/* deliberate deviation from 7.3.10dope, which has no block devices)  */
/* State persists in IndexedDB (browsers) */
/* except partition size/files, which is the point of vfs expand.     */
/* ------------------------------------------------------------------ */
var MiB = 1024 * 1024;
var partState = null;
function defaultPartState() {
  return {
    diskMiB: 768,
    vfsSizeMiB: 768,
    allowUserExpand: true,
    partitions: [
      { name: 'vda1', startMiB: 1, sizeMiB: 767, type: '83',
        fstype: 'idbfs', label: 'mouse-enterprise', uuid: 'MOUSE-0001',
        mountpoint: '/', files: {} }
    ]
  };
}
function ensurePartState() {
  if (!partState) partState = defaultPartState();
  return partState;
}
function savePartState() {
  ensurePartState();
  if (idb) {
    try {
      idb.transaction('meta', 'readwrite').objectStore('meta')
        .put(JSON.stringify(partState), 'partitions');
    } catch (e) { /* best effort */ }
  }
  /* keep /etc/vfs.conf in sync when root exists */
  var n = vfs.get('/etc/vfs.conf');
  if (n) n.content = vfsConfText();
}
function loadPartState() {
  return new Promise(function (resolve) {
    ensurePartState();
    if (!idb) return resolve();
    try {
      var req = idb.transaction('meta', 'readonly').objectStore('meta')
        .get('partitions');
      req.onsuccess = function () {
        try {
          if (req.result) {
            var parsed = JSON.parse(req.result);
            if (parsed && parsed.partitions) partState = parsed;
          }
        } catch (e) { /* keep default */ }
        resolve();
      };
      req.onerror = function () { resolve(); };
    } catch (e) { resolve(); }
  });
}
function vfsConfText() {
  var st = ensurePartState();
  return '# mousekernel VFS partition configuration\n' +
    '# `vfs expand 2G` / `vfs resize 5G` update size; df reflects it.\n' +
    'size=' + st.vfsSizeMiB + 'M\n' +
    'allow_user_expand=' + (st.allowUserExpand ? 'true' : 'false') + '\n' +
    'device=/dev/vda\nroot_partition=/dev/vda1\n';
}
function parseSize(s) {
  var m = String(s || '').trim().match(/^([0-9]*\.?[0-9]+)\s*([KMGT]?i?B?)?$/i);
  if (!m) return null;
  var v = parseFloat(m[1]), unit = (m[2] || 'M').toUpperCase();
  var mult = { '': MiB, K: 1024, KB: 1024, M: MiB, MB: MiB, MIB: MiB,
               G: 1024 * MiB, GB: 1024 * MiB, GIB: 1024 * MiB,
               T: 1024 * 1024 * MiB, TB: 1024 * 1024 * MiB }[unit];
  if (mult == null) return null;
  return Math.round(v * mult);
}
function rootPartition() {
  var st = ensurePartState();
  return st.partitions.filter(function (p) { return p.mountpoint === '/'; })[0] ||
         st.partitions[0];
}
function usedBytes() {
  var total = 0;
  vfs.forEach(function (n) {
    if (n.type === 'file') total += toBytes(n.content).length;
  });
  ensurePartState().partitions.forEach(function (p) {
    Object.keys(p.files || {}).forEach(function (k) {
      total += String(p.files[k]).length;
    });
  });
  return total;
}
function mountsText() {
  var st = ensurePartState();
  var out = '/dev/vda1 / ' + (rootPartition() ? rootPartition().fstype : 'idbfs') +
    ' rw,' + ROOT_MODE + ' 0 0\n' +
    'proc /proc proc rw,nosuid,nodev,noexec 0 0\n' +
    'devtmpfs /dev devtmpfs rw,nosuid 0 0\n' +
    'tmpfs /tmp tmpfs rw,nosuid,nodev 0 0\n';
  st.partitions.forEach(function (p) {
    if (p.mountpoint && p.mountpoint !== '/') {
      out += '/dev/' + p.name + ' ' + p.mountpoint + ' ' + p.fstype + ' rw 0 0\n';
    }
  });
  return out;
}
function partitionsText() {
  var st = ensurePartState();
  var out = 'major minor  #blocks  name\n\n';
  out += ' 254        0    ' + (st.diskMiB * 1024) + ' vda\n';
  st.partitions.forEach(function (p, i) {
    out += ' 254        ' + (i + 1) + '    ' + (p.sizeMiB * 1024) + ' ' + p.name + '\n';
  });
  return out;
}
function findPartition(dev) {
  var name = String(dev || '').replace(/^\/dev\//, '');
  return ensurePartState().partitions.filter(function (p) {
    return p.name === name;
  })[0] || null;
}
function mountResolve(p) {
  var st = ensurePartState();
  var best = null;
  st.partitions.forEach(function (part) {
    var mp = part.mountpoint;
    if (!mp || mp === '/') return;
    if (p === mp || p.indexOf(mp + '/') === 0) {
      if (!best || mp.length > best.mountpoint.length) best = part;
    }
  });
  if (!best) return null;
  var rel = p.slice(best.mountpoint.length) || '/';
  return { part: best, mountpoint: best.mountpoint, rel: rel };
}
function mountStat(m, p) {
  var files = m.part.files || {};
  if (m.rel === '/') {
    return { path: p, type: 'dir', size: 0, mode: 0o755, uid: 0, gid: 0, mtime: bootTime };
  }
  var key = m.rel.slice(1);
  if (Object.prototype.hasOwnProperty.call(files, key)) {
    var v = files[key];
    if (v && typeof v === 'object' && v.dir) {
      return { path: p, type: 'dir', size: 0, mode: 0o755, uid: 0, gid: 0, mtime: bootTime };
    }
    return { path: p, type: 'file', size: String(v).length, mode: 0o644, uid: 0, gid: 0, mtime: bootTime };
  }
  /* implicit directory */
  var prefix = key + '/';
  var isDir = Object.keys(files).some(function (k) { return k.indexOf(prefix) === 0; });
  if (isDir) return { path: p, type: 'dir', size: 0, mode: 0o755, uid: 0, gid: 0, mtime: bootTime };
  return null;
}
function mountList(m) {
  var files = m.part.files || {};
  var prefix = m.rel === '/' ? '' : m.rel.slice(1) + '/';
  var out = {};
  Object.keys(files).forEach(function (k) {
    if (prefix && k.indexOf(prefix) !== 0) return;
    var rest = k.slice(prefix.length);
    if (rest) out[rest.split('/')[0]] = true;
  });
  return Object.keys(out).sort();
}
function mountRead(m) {
  var files = m.part.files || {};
  var key = m.rel.slice(1);
  if (!Object.prototype.hasOwnProperty.call(files, key)) return null;
  var v = files[key];
  if (v && typeof v === 'object') return null;
  return enc(String(v));
}
function mountWrite(m, data, append) {
  if (m.rel === '/') return false;
  var key = m.rel.slice(1);
  if (!m.part.files) m.part.files = {};
  var text = dec(toBytes(data));
  m.part.files[key] = append && typeof m.part.files[key] === 'string'
    ? m.part.files[key] + text : text;
  savePartState();
  return true;
}
function mountMkdir(m) {
  if (m.rel === '/') return false;
  if (!m.part.files) m.part.files = {};
  m.part.files[m.rel.slice(1)] = { dir: true };
  savePartState();
  return true;
}
function mountRemove(m, recursive) {
  var files = m.part.files || {};
  var key = m.rel.slice(1);
  var prefix = key + '/';
  var kids = Object.keys(files).filter(function (k) { return k.indexOf(prefix) === 0; });
  if (kids.length && !recursive) return false;
  kids.forEach(function (k) { delete files[k]; });
  if (!Object.prototype.hasOwnProperty.call(files, key) && !kids.length) return false;
  delete files[key];
  savePartState();
  return true;
}
function syncBlockDevices() {
  /* /dev/vda + partition nodes, mountpoint dirs */
  var st = ensurePartState();
  vfs.set('/dev/vda', node('dev', 'vda', 0o660));
  st.partitions.forEach(function (p) {
    vfs.set('/dev/' + p.name, node('dev', p.name, 0o660));
    if (p.mountpoint && p.mountpoint !== '/' && !vfs.get(p.mountpoint)) {
      /* create parents */
      var cur = '';
      p.mountpoint.split('/').filter(Boolean).forEach(function (seg) {
        cur += '/' + seg;
        if (!vfs.get(cur)) vfs.set(cur, node('dir', '', 0o755));
      });
    }
  });
}

/* ------------------------------------------------------------------ */
/* /bin and /sbin programs                                            */
/* ------------------------------------------------------------------ */
function progHelp(name, usage) {
  return function (args, sess, io) {
    if (args.indexOf('--help') >= 0 || args.indexOf('-h') >= 0) {
      io.write(usage + '\n');
      return 0;
    }
    return null;
  };
}
var PROGRAMS = {
  'sh': async function (args, sess, io) {
    var plain = args.filter(function (a) { return a[0] !== '-'; });
    var ci = args.indexOf('-c');
    if (ci >= 0) return runShell(args[ci + 1] || '', sess, io);
    if (plain.length) {
      var data = vfsRead(plain[0], sess.cwd);
      if (data == null) { io.writeErr('sh: ' + plain[0] + ': No such file\n'); return 127; }
      var saved = sess.positional;
      sess.positional = plain.slice(1);
      try { return await runShell(dec(data), sess, io); }
      finally { sess.positional = saved; }
    }
    if (io.stdin) return runShell(io.stdin, sess, io);
    io.write('MouseKernel enterprise shell — type `help`\n');
    return 0;
  },
  'ls': function (args, sess, io) {
    var longFmt = false, all = false, human = false, targets = [];
    args.forEach(function (a) {
      if (/^-[lah1]+$/.test(a)) {
        if (a.indexOf('l') >= 0) longFmt = true;
        if (a.indexOf('a') >= 0) all = true;
        if (a.indexOf('h') >= 0) human = true;
      } else if (a === '--help') targets.push(a);
      else targets.push(a);
    });
    if (targets[0] === '--help') { io.write('usage: ls [-la] [file...]\n'); return 0; }
    if (!targets.length) targets = ['.'];
    var code = 0;
    targets.forEach(function (target, ti) {
      var p = normPath(target, sess.cwd);
      var st = vfsStat(p);
      if (!st) { io.writeErr('ls: ' + target + ': No such file or directory\n'); code = 1; return; }
      if (targets.length > 1) io.write(target + ':\n');
      if (st.type !== 'dir') {
        io.write(longFmt ? longLine(st, target, human) : target + '\n');
        return;
      }
      var names = vfsList(p) || [];
      if (all) names = ['.', '..'].concat(names);
      names.forEach(function (name) {
        if (longFmt) {
          var child = (name === '.' || name === '..')
            ? vfsStat(name === '.' ? p : parentPath(p))
            : vfsStat((p === '/' ? '' : p) + '/' + name);
          io.write(longLine(child, name, human));
        } else io.write(name + '\n');
      });
      if (ti < targets.length - 1) io.write('\n');
    });
    return code;
  },
  'cat': function (args, sess, io) {
    var number = false, files = [];
    args.forEach(function (a) {
      if (a === '-n') number = true;
      else if (a === '--help') files.push(a);
      else files.push(a);
    });
    if (files[0] === '--help') { io.write('usage: cat [-n] [file...]\n'); return 0; }
    if (!files.length) {
      io.write(number ? numberLines(io.stdin || '') : (io.stdin || ''));
      return 0;
    }
    var code = 0;
    files.forEach(function (f) {
      if (f === '-') { io.write(io.stdin || ''); return; }
      var st = vfsStat(f, sess.cwd);
      if (st && st.type === 'dir') {
        io.writeErr('cat: ' + f + ': Is a directory\n'); code = 1; return;
      }
      var data = vfsRead(f, sess.cwd);
      if (data == null) {
        io.writeErr('cat: ' + f + ': No such file or directory\n'); code = 1; return;
      }
      io.write(number ? numberLines(dec(data)) : dec(data));
    });
    return code;
  },
  'hexdump': function (args, sess, io) {
    var files = args.filter(function (a) { return a !== '-C' && a !== '-c'; });
    if (args.indexOf('--help') >= 0) { io.write('usage: hexdump -C [file...]\n'); return 0; }
    var chunks = [];
    if (!files.length) chunks.push(enc(io.stdin || ''));
    else {
      for (var i = 0; i < files.length; i++) {
        var data = vfsRead(files[i], sess.cwd);
        if (data == null) { io.writeErr('hexdump: ' + files[i] + ': No such file\n'); return 1; }
        chunks.push(data);
      }
    }
    chunks.forEach(function (bytes) {
      for (var off = 0; off < bytes.length; off += 16) {
        var slice = bytes.slice(off, off + 16);
        var hex = Array.from(slice).map(function (b) {
          return b.toString(16).padStart(2, '0');
        }).join(' ');
        var ascii = Array.from(slice).map(function (b) {
          return b >= 32 && b < 127 ? String.fromCharCode(b) : '.';
        }).join('');
        io.write(off.toString(16).padStart(8, '0') + '  ' +
          hex.padEnd(47, ' ') + '  |' + ascii + '|\n');
      }
      io.write(bytes.length.toString(16).padStart(8, '0') + '\n');
    });
    return 0;
  },
  'get': function (args, sess, io) {
    if (args.indexOf('--help') >= 0) {
      io.write('usage: get [-l] [name]...\n' +
        'Copy dropped/stored files (outside the root) into the\n' +
        'current directory. With no name, copy all of them.\n');
      return 0;
    }
    if (args.indexOf('-l') >= 0) {
      if (!dropped.size) { io.write('(no dropped files)\n'); return 0; }
      Array.from(dropped.keys()).sort().forEach(function (name) {
        io.write(name + '\t' + dropped.get(name).length + ' bytes\n');
      });
      return 0;
    }
    var names = args.filter(function (a) { return a[0] !== '-'; });
    if (!names.length) names = Array.from(dropped.keys()).sort();
    if (!names.length) {
      io.writeErr('get: nothing dropped yet. Drop a file on the page, ' +
        'or use Unionx.upload().\n');
      return 1;
    }
    var code = 0;
    names.forEach(function (name) {
      var base = name.split('/').pop();
      if (!dropped.has(base)) {
        io.writeErr('get: ' + name + ': not in the dropped store\n'); code = 1; return;
      }
      var target = normPath(base, sess.cwd);
      if (!vfsWrite(target, dropped.get(base), '/')) { code = 1; return; }
      io.write(base + ' (' + dropped.get(base).length + ' bytes)\n');
    });
    return code;
  },
  'top': async function (args, sess, io) {
    if (args.indexOf('--help') >= 0) { io.write('usage: top [-b] [-n N]\n'); return 0; }
    var batch = args.indexOf('-b') >= 0 || !io.tty;
    var ni = args.indexOf('-n');
    var rounds = ni >= 0 ? Math.max(1, parseInt(args[ni + 1], 10) || 1) : (batch ? 1 : 0);
    var done = 0;
    while (true) {
      if (!batch && terminal) terminal.clear();
      io.write(topText());
      done++;
      if (batch || (rounds && done >= rounds)) break;
      var key = await readKey(io, 1000);
      if (key === 'q' || key === 'Q' || key === '\x1b' || key === '\x03') break;
    }
    return 0;
  },
  'edit': async function (args, sess, io) {
    var file = args.filter(function (a) { return a[0] !== '-'; })[0];
    if (!file || args.indexOf('--help') >= 0) {
      io.write('usage: edit <file>   (Ctrl+S saves, Ctrl+Q ends)\n');
      return file ? 0 : 1;
    }
    var existing = vfsRead(file, sess.cwd);
    var text = existing ? dec(existing) : '';
    if (!io.tty || !terminal) {
      /* non-interactive fallback: stdin replaces the file */
      if (io.stdin) {
        if (!vfsWrite(file, io.stdin, sess.cwd)) {
          io.writeErr('edit: cannot write ' + file + '\n'); return 1;
        }
        io.write(file + ': ' + enc(io.stdin).length + ' bytes written\n');
        return 0;
      }
      io.write(text);
      return 0;
    }
    return editInteractive(file, text, sess, io);
  },

  /* ---- vfs + partition tools ---- */
  'vfs': function (args, sess, io) {
    var st = ensurePartState();
    var cmd = args[0] || 'status';
    if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
      io.write('usage: vfs status\n' +
        '       vfs expand <size>    grow the root partition (e.g. 2G)\n' +
        '       vfs resize <size>    set the root partition size\n' +
        '       vfs shrink <size>    shrink (not below used space)\n' +
        'Settings live in /etc/vfs.conf. df reflects the size at once.\n');
      return 0;
    }
    if (cmd === 'status') {
      var root = rootPartition();
      io.write('device:          /dev/vda (' + st.diskMiB + ' MiB)\n');
      io.write('root partition:  /dev/' + root.name + ' (' + root.sizeMiB +
        ' MiB, ' + root.fstype + ', mounted on /)\n');
      io.write('vfs size:        ' + st.vfsSizeMiB + ' MiB\n');
      io.write('used:            ' + fmtSize(usedBytes()) + '\n');
      io.write('allow_user_expand: ' + st.allowUserExpand + '\n');
      io.write('config:          /etc/vfs.conf\n');
      return 0;
    }
    if (cmd === 'expand' || cmd === 'resize' || cmd === 'shrink') {
      var bytes = parseSize(args[1]);
      if (bytes == null) {
        io.writeErr('vfs: ' + cmd + ' needs a size like 2G or 512M\n');
        return 1;
      }
      var targetMiB = Math.max(16, Math.round(bytes / MiB));
      if (cmd === 'expand' && targetMiB <= st.vfsSizeMiB) {
        io.write('vfs: already ' + st.vfsSizeMiB + ' MiB; nothing to expand\n');
        return 0;
      }
      if (cmd === 'shrink' && targetMiB * MiB < usedBytes()) {
        io.writeErr('vfs: cannot shrink below used space (' +
          fmtSize(usedBytes()) + ')\n');
        return 1;
      }
      st.vfsSizeMiB = targetMiB;
      var rp = rootPartition();
      rp.sizeMiB = Math.max(1, targetMiB - 1);
      st.diskMiB = Math.max(st.diskMiB, targetMiB);
      /* grow disk to fit all partitions */
      var end = 1;
      st.partitions.forEach(function (p) {
        p.startMiB = end; end += p.sizeMiB;
      });
      st.diskMiB = Math.max(st.diskMiB, end);
      savePartState();
      syncBlockDevices();
      io.write('vfs: root partition is now ' + targetMiB + ' MiB\n');
      return 0;
    }
    io.writeErr('vfs: unknown command ' + cmd + ' (try `vfs help`)\n');
    return 1;
  },
  'lsblk': function (args, sess, io) {
    var st = ensurePartState();
    io.write('NAME   MAJ:MIN RM  SIZE RO TYPE MOUNTPOINTS\n');
    io.write('vda    254:0    0 ' + fmtSize(st.diskMiB * MiB).padStart(5) +
      '  0 disk\n');
    st.partitions.forEach(function (p, i) {
      io.write((i === st.partitions.length - 1 ? '└─' : '├─') + p.name +
        ' 254:' + (i + 1) + '    0 ' + fmtSize(p.sizeMiB * MiB).padStart(5) +
        '  0 part ' + (p.mountpoint || '') + '\n');
    });
    return 0;
  },
  'blkid': function (args, sess, io) {
    var st = ensurePartState();
    var targets = args.filter(function (a) { return a[0] !== '-'; });
    var parts = targets.length
      ? targets.map(findPartition).filter(Boolean)
      : st.partitions;
    if (targets.length && !parts.length) {
      io.writeErr('blkid: ' + targets[0] + ': no such device\n'); return 1;
    }
    parts.forEach(function (p) {
      io.write('/dev/' + p.name + ': LABEL="' + p.label + '" UUID="' + p.uuid +
        '" TYPE="' + p.fstype + '" PARTUUID="' + p.uuid.toLowerCase() + '"\n');
    });
    return 0;
  },
  'mount': function (args, sess, io) {
    if (!args.length) { io.write(mountsText()); return 0; }
    var type = null, plain = [];
    for (var i = 0; i < args.length; i++) {
      if (args[i] === '-t') type = args[++i];
      else if (args[i] === '-o') i++;
      else if (args[i][0] !== '-') plain.push(args[i]);
    }
    if (plain.length < 2) {
      io.writeErr('usage: mount [-t type] <device> <dir>\n'); return 1;
    }
    var part = findPartition(plain[0]);
    var dir = normPath(plain[1], sess.cwd);
    if (!part) {
      if (['proc','tmpfs','devtmpfs','rootfs'].indexOf(type || plain[0]) >= 0) return 0;
      io.writeErr('mount: ' + plain[0] + ': no such device\n'); return 1;
    }
    if (type && type !== part.fstype) {
      io.writeErr('mount: ' + plain[0] + ' is ' + part.fstype + ', not ' + type + '\n');
      return 1;
    }
    if (!vfsStat(dir)) vfsMkdir(dir, '/');
    part.mountpoint = dir;
    savePartState();
    syncBlockDevices();
    return 0;
  },
  'umount': function (args, sess, io) {
    var target = args.filter(function (a) { return a[0] !== '-'; })[0];
    if (!target) { io.writeErr('usage: umount <dir|device>\n'); return 1; }
    var st = ensurePartState();
    var part = findPartition(target) || st.partitions.filter(function (p) {
      return p.mountpoint === normPath(target, sess.cwd);
    })[0];
    if (!part || !part.mountpoint) {
      io.writeErr('umount: ' + target + ': not mounted\n'); return 1;
    }
    if (part.mountpoint === '/') {
      io.writeErr('umount: /: target is busy\n'); return 1;
    }
    part.mountpoint = null;
    savePartState();
    return 0;
  },
  'df': function (args, sess, io) {
    var human = args.some(function (a) { return a.indexOf('h') >= 0; });
    var st = ensurePartState();
    function row(fs, sizeMiB, used, mp) {
      var totalKb = sizeMiB * 1024;
      var usedKb = Math.min(totalKb, Math.ceil(used / 1024));
      var availKb = totalKb - usedKb;
      var pct = totalKb ? Math.round(usedKb / totalKb * 100) : 0;
      if (human) {
        io.write(fs.padEnd(16) + fmtSize(sizeMiB * MiB).padStart(6) + ' ' +
          fmtSize(used).padStart(6) + ' ' + fmtSize(availKb * 1024).padStart(6) +
          ' ' + String(pct).padStart(3) + '% ' + mp + '\n');
      } else {
        io.write(fs.padEnd(16) + String(totalKb).padStart(10) + ' ' +
          String(usedKb).padStart(8) + ' ' + String(availKb).padStart(9) +
          ' ' + String(pct).padStart(3) + '% ' + mp + '\n');
      }
    }
    io.write(human
      ? 'Filesystem       Size  Used Avail Use% Mounted on\n'
      : 'Filesystem     1K-blocks    Used Available Use% Mounted on\n');
    row('/dev/vda1', st.vfsSizeMiB, usedBytes(), '/');
    st.partitions.forEach(function (p) {
      if (p.mountpoint && p.mountpoint !== '/') {
        var used = Object.keys(p.files || {}).reduce(function (acc, k) {
          return acc + String(p.files[k]).length;
        }, 0);
        row('/dev/' + p.name, p.sizeMiB, used, p.mountpoint);
      }
    });
    row('tmpfs', Math.floor(RAM_BYTES / MiB / 2), 0, '/tmp');
    return 0;
  },
  'du': function (args, sess, io) {
    var human = args.some(function (a) { return /^-[sh]+$/.test(a) && a.indexOf('h') >= 0; });
    var targets = args.filter(function (a) { return a[0] !== '-'; });
    if (!targets.length) targets = ['.'];
    var code = 0;
    targets.forEach(function (t) {
      var size = duSize(normPath(t, sess.cwd));
      if (size == null) { io.writeErr('du: ' + t + ': No such file\n'); code = 1; return; }
      io.write((human ? fmtSize(size) : String(Math.ceil(size / 1024))) + '\t' + t + '\n');
    });
    return code;
  },
  'fdisk': function (args, sess, io) {
    var st = ensurePartState();
    if (args.indexOf('-l') >= 0 || !args.length ||
        args.filter(function (a) { return a[0] !== '-'; }).length) {
      io.write('Disk /dev/vda: ' + fmtSize(st.diskMiB * MiB) + ', ' +
        (st.diskMiB * MiB) + ' bytes, ' + (st.diskMiB * 2048) + ' sectors\n');
      io.write('Units: sectors of 1 * 512 = 512 bytes\n');
      io.write('Disklabel type: gpt\nDisk identifier: MOUSEKERNEL-VDA\n\n');
      io.write('Device      Start       End   Sectors   Size Type\n');
      st.partitions.forEach(function (p) {
        var start = p.startMiB * 2048;
        var sectors = p.sizeMiB * 2048;
        io.write(('/dev/' + p.name).padEnd(12) + String(start).padStart(8) +
          String(start + sectors - 1).padStart(10) +
          String(sectors).padStart(10) + ' ' +
          fmtSize(p.sizeMiB * MiB).padStart(6) + ' Linux filesystem\n');
      });
      return 0;
    }
    io.write('usage: fdisk -l [device]\n');
    return 0;
  },
  'parted': function (args, sess, io) {
    var st = ensurePartState();
    var plain = args.filter(function (a) { return a !== '-s' && a !== '--script'; });
    var cmd = plain.filter(function (a) {
      return ['print','mkpart','rm','resizepart','unit'].indexOf(a) >= 0;
    })[0] || 'print';
    if (cmd === 'print') {
      io.write('Model: MouseKernel Virtual Disk (mouse)\n');
      io.write('Disk /dev/vda: ' + st.diskMiB + 'MiB\n');
      io.write('Sector size (logical/physical): 512B/512B\n');
      io.write('Partition Table: gpt\n\n');
      io.write('Number  Start   End     Size    File system  Name  Flags\n');
      st.partitions.forEach(function (p, i) {
        io.write(' ' + (i + 1) + '      ' + p.startMiB + 'MiB  ' +
          (p.startMiB + p.sizeMiB) + 'MiB  ' + p.sizeMiB + 'MiB  ' +
          p.fstype.padEnd(12) + ' ' + p.label +
          (p.mountpoint === '/' ? '  root' : '') + '\n');
      });
      return 0;
    }
    if (cmd === 'mkpart') {
      /* parted /dev/vda mkpart <name> <fstype> <start> <end>  (MiB or size) */
      var idx = plain.indexOf('mkpart');
      var name = plain[idx + 1] || 'data';
      var fstype = plain[idx + 2] || 'idbfs';
      var startB = parseSize(plain[idx + 3]);
      var endB = parseSize(plain[idx + 4]);
      var lastEnd = 1;
      st.partitions.forEach(function (p) {
        lastEnd = Math.max(lastEnd, p.startMiB + p.sizeMiB);
      });
      var startMiB = startB != null ? Math.round(startB / MiB) : lastEnd;
      var sizeMiB = endB != null
        ? Math.max(1, Math.round(endB / MiB) - startMiB) : 64;
      var num = st.partitions.length + 1;
      st.partitions.push({
        name: 'vda' + num, startMiB: startMiB, sizeMiB: sizeMiB, type: '83',
        fstype: fstype, label: name, uuid: 'MOUSE-' + String(num).padStart(4, '0'),
        mountpoint: null, files: {}
      });
      st.diskMiB = Math.max(st.diskMiB, startMiB + sizeMiB);
      savePartState(); syncBlockDevices();
      io.write('created /dev/vda' + num + ' (' + sizeMiB + ' MiB, ' + fstype + ')\n');
      return 0;
    }
    if (cmd === 'rm') {
      var n = parseInt(plain[plain.indexOf('rm') + 1], 10);
      var part = st.partitions[n - 1];
      if (!part) { io.writeErr('parted: no partition ' + n + '\n'); return 1; }
      if (part.mountpoint === '/') {
        io.writeErr('parted: cannot remove the root partition\n'); return 1;
      }
      st.partitions.splice(n - 1, 1);
      savePartState(); syncBlockDevices();
      return 0;
    }
    if (cmd === 'resizepart') {
      var rn = parseInt(plain[plain.indexOf('resizepart') + 1], 10);
      var rend = parseSize(plain[plain.indexOf('resizepart') + 2]);
      var rpart = st.partitions[rn - 1];
      if (!rpart || rend == null) { io.writeErr('usage: parted resizepart N END\n'); return 1; }
      rpart.sizeMiB = Math.max(1, Math.round(rend / MiB) - rpart.startMiB);
      if (rpart.mountpoint === '/') st.vfsSizeMiB = rpart.sizeMiB + 1;
      st.diskMiB = Math.max(st.diskMiB, rpart.startMiB + rpart.sizeMiB);
      savePartState(); syncBlockDevices();
      return 0;
    }
    io.write('usage: parted [device] print|mkpart|rm|resizepart\n');
    return 0;
  },
  'mkfs': function (args, sess, io) { return mkfsImpl(null, args, sess, io); },
  'mkfs.ext4': function (args, sess, io) { return mkfsImpl('ext4', args, sess, io); },
  'mkfs.vfat': function (args, sess, io) { return mkfsImpl('vfat', args, sess, io); },
  'mkfs.idbfs': function (args, sess, io) { return mkfsImpl('idbfs', args, sess, io); },
  'fsck': function (args, sess, io) {
    var targets = args.filter(function (a) { return a[0] !== '-'; });
    if (!targets.length) targets = ['/dev/vda1'];
    var code = 0;
    targets.forEach(function (t) {
      var part = findPartition(t);
      if (!part) { io.writeErr('fsck: ' + t + ': no such device\n'); code = 1; return; }
      var count = Object.keys(part.files || {}).length;
      io.write('/dev/' + part.name + ': clean, ' + count + ' files, ' +
        part.sizeMiB + ' MiB (' + part.fstype + ')\n');
    });
    return code;
  }
};
function mkfsImpl(fstype, args, sess, io) {
  var type = fstype, label = null, plain = [];
  for (var i = 0; i < args.length; i++) {
    if (args[i] === '-t') type = args[++i];
    else if (args[i] === '-L') label = args[++i];
    else if (args[i][0] !== '-') plain.push(args[i]);
  }
  type = type || 'idbfs';
  if (['ext4','vfat','idbfs'].indexOf(type) < 0) {
    io.writeErr('mkfs: ' + type + ': filesystem not in this kernel\n');
    return 1;
  }
  var part = findPartition(plain[0]);
  if (!part) { io.writeErr('mkfs: ' + (plain[0] || '') + ': no such device\n'); return 1; }
  if (part.mountpoint === '/') {
    io.writeErr('mkfs: /dev/' + part.name + ' is mounted on /; refusing\n');
    return 1;
  }
  part.fstype = type;
  if (label) part.label = label;
  part.files = {};
  part.uuid = 'MOUSE-' + Math.floor(Math.random() * 0xffff).toString(16).toUpperCase().padStart(4, '0');
  savePartState();
  io.write('mkfs.' + type + ': /dev/' + part.name + ' (' + part.sizeMiB +
    ' MiB) label="' + part.label + '" uuid=' + part.uuid + '\n');
  return 0;
}
function duSize(p) {
  var st = vfsStat(p);
  if (!st) return null;
  if (st.type !== 'dir') return st.size;
  var total = 0;
  (vfsList(p) || []).forEach(function (name) {
    var s = duSize((p === '/' ? '' : p) + '/' + name);
    if (s) total += s;
  });
  return total;
}
function longLine(st, name, human) {
  if (!st) return name + '\n';
  var perms = (st.rawType === 'link' ? 'l' : st.type === 'dir' ? 'd' : '-') +
    [0o400,0o200,0o100,0o040,0o020,0o010,0o004,0o002,0o001].map(function (bit, i) {
      return (st.mode & bit) ? 'rwxrwxrwx'[i] : '-';
    }).join('');
  var d = new Date(st.mtime || bootTime);
  var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  var date = months[d.getMonth()] + ' ' + String(d.getDate()).padStart(2, ' ') +
    ' ' + String(d.getHours()).padStart(2, '0') + ':' +
    String(d.getMinutes()).padStart(2, '0');
  return perms + ' 1 ' + (typeof entUserName === 'function' ? entUserName(st.uid || 0) : 'root') +
    ' ' + (typeof entGroupName === 'function' ? entGroupName(st.gid || 0) : 'root') + ' ' +
    String(human ? fmtSize(st.size) : st.size).padStart(8) + ' ' +
    date + ' ' + name + (st.type === 'dir' ? '/' : '') +
    (st.rawType === 'link' && st.target ? ' -> ' + st.target : '') + '\n';
}
function numberLines(text) {
  return linesOf(text).map(function (l, i) {
    return String(i + 1).padStart(6) + '\t' + l;
  }).join('\n') + (text ? '\n' : '');
}
function topText() {
  var up = Math.floor(nowSec());
  var totalKb = Math.floor(RAM_BYTES / 1024);
  var usedKb = Math.floor(totalKb * 0.22);
  var out = 'top - up ' + Math.floor(up / 60) + ' min,  1 user,  load average: 0.00, 0.00, 0.00\n';
  out += 'Tasks: ' + processes.length + ' total,   1 running\n';
  out += 'MiB Mem :   ' + (RAM_BYTES / MiB).toFixed(1) + ' total,   ' +
    ((totalKb - usedKb) / 1024).toFixed(1) + ' free,   ' +
    (usedKb / 1024).toFixed(1) + ' used\n';
  out += 'MiB Swap:      0.0 total\n\n';
  out += '  PID USER      PR  NI    VIRT    RES  %CPU  %MEM     TIME+ COMMAND\n';
  processes.forEach(function (p) {
    out += String(p.pid).padStart(5) + ' root      20   0    4096   1024   0.0   1.0   0:00.00 ' + p.name + '\n';
  });
  return out;
}

/* ------------------------------------------------------------------ */
/* Games / demos / sound (original JS; no copied assets)              */
/* Headless: a few frames, then exit. TTY: interactive until q/Esc.   */
/* ------------------------------------------------------------------ */
function readKey(io, timeoutMs) {
  if (!io.tty || !terminal) {
    return sleepMs(timeoutMs || 0).then(function () { return null; });
  }
  return terminal.readKey(timeoutMs);
}

/* ---- upload / download (browser <-> VFS) ---- */
async function fileToBytes(f) {
  if (f && typeof f.arrayBuffer === 'function') return new Uint8Array(await f.arrayBuffer());
  if (f && f.data !== undefined) return toBytes(f.data);
  if (f && f.content !== undefined) return toBytes(f.content);
  return toBytes(f);
}
async function saveUploadedFiles(files, dir, sess) {
  var targetDir = normPath(dir || sess.cwd, sess.cwd);
  var st = vfsStat(targetDir);
  if (!st || st.type !== 'dir') throw new Error('not a directory: ' + (dir || sess.cwd));
  var saved = [];
  var list = Array.prototype.slice.call(files || []);
  for (var i = 0; i < list.length; i++) {
    var name = baseName(String((list[i] && list[i].name) || 'file'));
    var path = (targetDir === '/' ? '' : targetDir) + '/' + name;
    if (!vfsWrite(path, await fileToBytes(list[i]))) {
      throw new Error('cannot write: ' + path);
    }
    saved.push(path);
  }
  return saved;
}
function pickFiles() {
  return new Promise(function (resolve, reject) {
    if (typeof document === 'undefined' || !document.createElement || !document.body) {
      reject(new Error('no file picker here'));
      return;
    }
    var input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    if (input.style) input.style.display = 'none';
    var settled = false;
    function done(files) {
      if (settled) return;
      settled = true;
      if (input.remove) input.remove();
      resolve(files || []);
    }
    input.onchange = function () { done(Array.prototype.slice.call(input.files || [])); };
    input.oncancel = function () { done([]); };
    document.body.appendChild(input);
    input.click();
  });
}
function downloadToBrowser(path, sess) {
  var data = vfsRead(path, sess.cwd);
  if (data == null) throw new Error('ENOENT: ' + path);
  if (typeof document === 'undefined' || !document.createElement ||
      typeof Blob === 'undefined' || typeof URL === 'undefined' ||
      !URL.createObjectURL) {
    throw new Error('no browser download here');
  }
  var blob = new Blob([data], { type: 'application/octet-stream' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url;
  a.download = baseName(normPath(path, sess.cwd));
  if (document.body && document.body.appendChild) document.body.appendChild(a);
  a.click();
  if (a.remove) a.remove();
  if (URL.revokeObjectURL) {
    setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) {} }, 1000);
  }
  return a.download;
}
PROGRAMS['upload'] = async function (args, sess, io) {
  if (args.indexOf('--help') >= 0 || args.indexOf('-h') >= 0) {
    io.write('usage: upload [dir]\n' +
      'Open the browser file picker and save the chosen file(s) into\n' +
      'the VFS (default: current directory). Prints saved paths.\n');
    return 0;
  }
  var dir = args[0] || sess.cwd;
  var st = vfsStat(dir, sess.cwd);
  if (!st || st.type !== 'dir') {
    io.writeErr('upload: ' + dir + ': not a directory\n');
    return 1;
  }
  var files;
  try { files = await pickFiles(); }
  catch (e) {
    io.writeErr('upload: no file picker here (headless). ' +
      'Use Unionx.upload(files) from the page, then `get`.\n');
    return 1;
  }
  if (!files.length) { io.writeErr('upload: cancelled\n'); return 1; }
  try {
    var saved = await saveUploadedFiles(files, dir, sess);
    saved.forEach(function (p) { io.write(p + '\n'); });
    return 0;
  } catch (e) {
    io.writeErr('upload: ' + (e && e.message ? e.message : e) + '\n');
    return 1;
  }
};
PROGRAMS['download'] = function (args, sess, io) {
  if (args.indexOf('--help') >= 0 || args.indexOf('-h') >= 0 || !args.length) {
    io.write('usage: download <file>\n' +
      'Download a VFS file through the browser.\n');
    return args.length ? 0 : 1;
  }
  var code = 0;
  args.forEach(function (path) {
    var data = vfsRead(path, sess.cwd);
    if (data == null) {
      io.writeErr('download: ' + path + ': No such file\n');
      code = 1;
      return;
    }
    try {
      var name = downloadToBrowser(path, sess);
      io.write('downloading ' + name + ' (' + data.length + ' bytes)\n');
    } catch (e) {
      io.writeErr('download: no browser download here (headless). ' +
        'Use Unionx.download(path) from the page.\n');
      code = 1;
    }
  });
  return code;
};
/* ===== enterprise commands fragment ===== */
/* ================================================================== */
/* MouseKernel 7.4 enterprise command set (fragment)                  */
/*                                                                    */
/* Plain fragment: no wrapper, no imports/exports. Insert inside the  */
/* existing mousekernel IIFE AFTER the BUILTINS and PROGRAMS objects  */
/* are defined and BEFORE the boot section. It registers commands     */
/* into PROGRAMS, and also into BUILTINS for names the base shell     */
/* already treats as builtins (cp, grep, env, ...), because the base  */
/* dispatcher checks BUILTINS first; without that, the old trimmed    */
/* builtin would shadow the enterprise version. ENTERPRISE_COMMANDS   */
/* lists every name registered here, for the integrator to merge      */
/* into BIN_PROGRAMS so /bin entries are created for them.            */
/*                                                                    */
/* Assumed globals (from base): vfs (Map path->node), node, normPath, */
/* parentPath, baseName, vfsStat, vfsList, vfsRead, vfsWrite,         */
/* vfsMkdir, vfsRemove, linesOf, enc, dec, toBytes, escRe, fmtSize,   */
/* processes, nextPid, nowSec, sleepMs, terminal, session,            */
/* scheduleRootSave, ensurePartState, partState, mountsText,          */
/* usedBytes, rootPartition, duSize, longLine, numberLines, topText,  */
/* bootLog, readKey, runShell, RAM_BYTES, VERSION, KERNEL_RELEASE,    */
/* BIN_PROGRAMS, SBIN_PROGRAMS, BUILTINS, PROGRAMS, MiB.              */
/* Optional globals (guarded, define BEFORE this fragment if used):   */
/*   USERS  = [{name,uid,gid,home,shell}, ...]  (or {name:{uid,gid}}) */
/*   GROUPS = [{name,gid,members:[name...]}, ...]                     */
/*   AUDIT_LOG = [string|{time,msg}, ...]  (shown by dmesg)           */
/* Session may carry uid/user/gid/gids; uid 0 or absent means root.   */
/*                                                                    */
/* Symlinks: node {type:'link', content:target, mode:0o777}. Hard     */
/* links share one node object between two vfs keys, so writes and    */
/* chmod through either name are visible through both (until a        */
/* snapshot restore, which stores content per path). Commands here    */
/* follow links themselves via resolveLink()/entStat()/entRead().     */
/* INTEGRATOR PATCHES still wanted in base for full consistency:      */
/*  1. vfsStat: report link size as target length; keep type 'link'.  */
/*  2. vfsRead/vfsWrite/vfsList: follow a leading link node (resolve  */
/*     relative targets against parentPath, cap chain at 40) so the   */
/*     shell, redirects and page API see through links too.           */
/*  3. snapshotRoot: keep 'link' entries and uid/gid;                 */
/*     overlayRootSnapshot: restore them. Base snapshot drops links   */
/*     and ownership today, so they would not survive a reboot.       */
/*  4. longLine: 'l' type char and 'name -> target' for links.        */
/*                                                                    */
/* Known limits: io.write is text, so binary written to stdout        */
/* (gzip -c, tar cf -, zip -) is emitted as a latin-1 string and a    */
/* shell redirect will re-encode it as UTF-8; use file outputs for    */
/* binary data. `yes` stops after 1 MiB. `timeout` cannot stop JS     */
/* that is already running; it mutes late output and returns 124.     */
/* `shred` overwrites the live VFS node, but older IndexedDB          */
/* snapshots may still hold copies.                                   */
/* ================================================================== */

var ENTERPRISE_COMMANDS = [];
function entReg(name, fn, alsoBuiltin) {
  PROGRAMS[name] = fn;
  if (alsoBuiltin && typeof BUILTINS !== 'undefined' && BUILTINS) {
    BUILTINS[name] = fn;
  }
  if (ENTERPRISE_COMMANDS.indexOf(name) < 0) ENTERPRISE_COMMANDS.push(name);
  return fn;
}

/* ---------------- users, groups, permissions ---------------- */
function entUsersRaw() {
  try { return (typeof USERS !== 'undefined' && USERS) ? USERS : null; }
  catch (e) { return null; }
}
function entGroupsRaw() {
  try { return (typeof GROUPS !== 'undefined' && GROUPS) ? GROUPS : null; }
  catch (e) { return null; }
}
function entUserList() {
  var raw = entUsersRaw(), out = [];
  if (Array.isArray(raw)) {
    raw.forEach(function (u) {
      if (u && u.name != null) {
        out.push({ name: String(u.name),
                   uid: u.uid == null ? 0 : Number(u.uid),
                   gid: u.gid == null ? (u.uid == null ? 0 : Number(u.uid))
                                       : Number(u.gid),
                   home: u.home || '/', shell: u.shell || '/bin/sh' });
      }
    });
  } else if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach(function (name) {
      var u = raw[name];
      if (typeof u === 'number') u = { uid: u, gid: u };
      u = u || {};
      out.push({ name: name, uid: u.uid == null ? 0 : Number(u.uid),
                 gid: u.gid == null ? Number(u.uid || 0) : Number(u.gid),
                 home: u.home || '/', shell: u.shell || '/bin/sh' });
    });
  }
  if (!out.some(function (u) { return u.uid === 0; })) {
    out.unshift({ name: 'root', uid: 0, gid: 0, home: '/', shell: '/bin/sh' });
  }
  return out;
}
function entGroupList() {
  var raw = entGroupsRaw(), out = [];
  if (Array.isArray(raw)) {
    raw.forEach(function (g) {
      if (g && g.name != null) {
        out.push({ name: String(g.name),
                   gid: g.gid == null ? 0 : Number(g.gid),
                   members: Array.isArray(g.members) ? g.members.map(String) : [] });
      }
    });
  } else if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach(function (name) {
      var g = raw[name];
      if (typeof g === 'number') g = { gid: g };
      g = g || {};
      out.push({ name: name, gid: g.gid == null ? 0 : Number(g.gid),
                 members: Array.isArray(g.members) ? g.members.map(String) : [] });
    });
  }
  if (!out.some(function (g) { return g.gid === 0; })) {
    out.unshift({ name: 'root', gid: 0, members: [] });
  }
  return out;
}
function entLookupUser(nameOrId) {
  if (nameOrId == null || nameOrId === '') return null;
  var list = entUserList(), i;
  if (/^\d+$/.test(String(nameOrId))) {
    var uid = Number(nameOrId);
    for (i = 0; i < list.length; i++) if (list[i].uid === uid) return list[i];
    return { name: String(uid), uid: uid, gid: uid, home: '/', shell: '/bin/sh' };
  }
  for (i = 0; i < list.length; i++) {
    if (list[i].name === String(nameOrId)) return list[i];
  }
  return null;
}
function entLookupGroup(nameOrId) {
  if (nameOrId == null || nameOrId === '') return null;
  var list = entGroupList(), i;
  if (/^\d+$/.test(String(nameOrId))) {
    var gid = Number(nameOrId);
    for (i = 0; i < list.length; i++) if (list[i].gid === gid) return list[i];
    return { name: String(gid), gid: gid, members: [] };
  }
  for (i = 0; i < list.length; i++) {
    if (list[i].name === String(nameOrId)) return list[i];
  }
  return null;
}
function entUserName(uid) {
  var u = entUserList().filter(function (x) { return x.uid === Number(uid); })[0];
  return u ? u.name : String(uid);
}
function entGroupName(gid) {
  var g = entGroupList().filter(function (x) { return x.gid === Number(gid); })[0];
  return g ? g.name : String(gid);
}
function entSessUser(sess) {
  sess = sess || {};
  if (sess.uid != null) {
    var byUid = entLookupUser(sess.uid);
    if (sess.user && byUid && byUid.name !== String(sess.user)) {
      var byName = entLookupUser(sess.user);
      if (byName) return byName;
    }
    return byUid || { name: 'root', uid: 0, gid: 0 };
  }
  var name = sess.user || (sess.vars && sess.vars.USER) || 'root';
  return entLookupUser(name) || { name: String(name), uid: 0, gid: 0 };
}
function entSessUid(sess) { return entSessUser(sess).uid; }
function entSessGids(sess) {
  sess = sess || {};
  var user = entSessUser(sess), gids = [];
  function add(g) {
    g = Number(g);
    if (!isNaN(g) && gids.indexOf(g) < 0) gids.push(g);
  }
  add(sess.gid != null ? sess.gid : user.gid);
  if (Array.isArray(sess.gids)) sess.gids.forEach(add);
  entGroupList().forEach(function (g) {
    if (g.members.indexOf(user.name) >= 0) add(g.gid);
  });
  return gids;
}
/* bit: 4 read, 2 write, 1 execute. Root (uid 0 / no uid) bypasses. */
function entCan(sess, nodeOrStat, bit) {
  if (!nodeOrStat) return false;
  var uid = entSessUid(sess);
  if (uid === 0) return true;
  var mode = nodeOrStat.mode == null ? 0o644 : nodeOrStat.mode;
  var shift;
  if (Number(nodeOrStat.uid || 0) === uid) shift = 6;
  else if (entSessGids(sess).indexOf(Number(nodeOrStat.gid || 0)) >= 0) shift = 3;
  else shift = 0;
  return ((mode >> shift) & bit) === bit;
}
function entDeny(prog, path, io) {
  io.writeErr(prog + ': ' + path + ': Permission denied\n');
  return 1;
}

/* ---------------- links and stat ---------------- */
function entRawNode(absPath) {
  try { return vfs.get(absPath) || null; } catch (e) { return null; }
}
function entLstat(path, cwd) {
  var p = normPath(path, cwd || '/');
  var n = entRawNode(p);
  if (n) {
    var size = 0;
    if (n.type === 'file') size = toBytes(n.content).length;
    else if (n.type === 'link') size = String(n.content || '').length;
    else if (n.type === 'proc') {
      var d = vfsRead(p);
      size = d ? d.length : 0;
    }
    return { path: p, type: n.type === 'proc' || n.type === 'dev' ? 'file' : n.type,
             rawType: n.type, size: size, mode: n.mode == null ? 0o644 : n.mode,
             uid: n.uid || 0, gid: n.gid || 0, mtime: n.mtime || 0,
             target: n.type === 'link' ? String(n.content || '') : null,
             node: n };
  }
  var st = vfsStat(p);
  if (!st) return null;
  st.rawType = st.rawType || st.type;
  st.target = null;
  return st;
}
/* Follow a symlink chain; returns the final absolute path (which may
 * not exist for a broken link), or null on a loop. */
function resolveLink(path, cwd) {
  var p = normPath(path, cwd || '/'), seen = {};
  for (var hops = 0; hops < 40; hops++) {
    var n = entRawNode(p);
    if (!n || n.type !== 'link') return p;
    if (seen[p]) return null;
    seen[p] = true;
    p = normPath(String(n.content || ''), parentPath(p));
  }
  return null;
}
function entStat(path, cwd, follow) {
  var p = normPath(path, cwd || '/');
  var lst = entLstat(p);
  if (!lst) return null;
  if (follow === false || lst.type !== 'link') return lst;
  var resolved = resolveLink(p);
  if (!resolved) return null;
  var st = entLstat(resolved);
  if (!st || st.type === 'link') return null;
  st.linkPath = p;
  return st;
}
function entRead(path, cwd) {
  var p = normPath(path, cwd || '/');
  var lst = entLstat(p);
  if (lst && lst.type === 'link') {
    var resolved = resolveLink(p);
    if (!resolved) return null;
    p = resolved;
  }
  var n = entRawNode(p);
  if (n && n.type === 'file') return toBytes(n.content);
  if (n && n.type === 'dir') return null;
  return vfsRead(p);
}
function entListNames(absPath) {
  var resolved = resolveLink(absPath) || absPath;
  return vfsList(resolved);
}
function entJoinDisplay(display, name) {
  if (display === '/') return '/' + name;
  return display.replace(/\/+$/, '') + '/' + name;
}
function entIsVirtual(absPath) {
  return absPath === '/proc' || absPath.indexOf('/proc/') === 0 ||
         absPath === '/dev' || absPath.indexOf('/dev/') === 0;
}
/* Recursive walk. Entries: {display,path,lstat,stat,depth}; stat is
 * null for a broken link. Errors collect into opts.errors if given. */
function entWalk(startDisplay, sess, opts) {
  opts = opts || {};
  var startAbs = normPath(startDisplay, sess.cwd);
  var out = [], visitedDirs = {};
  function visit(display, abs, depth) {
    var lst = entLstat(abs);
    if (!lst) {
      if (opts.errors) opts.errors.push(display);
      return;
    }
    var st = lst.type === 'link' ? entStat(abs) : lst;
    out.push({ display: display, path: abs, lstat: lst, stat: st, depth: depth });
    var descend = st && st.type === 'dir' &&
      (lst.type !== 'link' || opts.followLinks) &&
      (opts.maxDepth == null || depth < opts.maxDepth);
    if (!descend) return;
    if (opts.skipVirtual && entIsVirtual(abs) &&
        !entIsVirtual(startAbs)) return;
    var real = resolveLink(abs) || abs;
    if (visitedDirs[real]) return;
    visitedDirs[real] = true;
    var names = entListNames(abs) || [];
    names.slice().sort().forEach(function (name) {
      visit(entJoinDisplay(display, name),
            (abs === '/' ? '' : abs) + '/' + name, depth + 1);
    });
  }
  visit(startDisplay, startAbs, 0);
  return out;
}
function entWriteFile(prog, path, data, sess, io, append) {
  var p = normPath(path, sess.cwd);
  var lst = entLstat(p), target = p;
  if (lst && lst.type === 'link') {
    target = resolveLink(p);
    if (!target) {
      io.writeErr(prog + ': ' + path + ': Too many levels of symbolic links\n');
      return false;
    }
  }
  var st = entLstat(target);
  if (st && st.type === 'dir') {
    io.writeErr(prog + ': ' + path + ': Is a directory\n');
    return false;
  }
  if (st && !entCan(sess, st, 2)) { entDeny(prog, path, io); return false; }
  if (!st) {
    var parent = entStat(parentPath(target));
    if (!parent || parent.type !== 'dir') {
      io.writeErr(prog + ': ' + path + ': No such file or directory\n');
      return false;
    }
    if (!entCan(sess, parent, 3)) { entDeny(prog, path, io); return false; }
  }
  if (!vfsWrite(target, data, '/')) {
    io.writeErr(prog + ': ' + path + ': cannot write\n');
    return false;
  }
  var n = entRawNode(target);
  if (n && !st) {
    n.mode = 0o666 & ~(sess.umask == null ? 0o022 : sess.umask);
    n.uid = entSessUid(sess);
    n.gid = entSessGids(sess)[0] || 0;
  }
  return true;
}
function entRemoveRaw(absPath) {
  if (entRawNode(absPath)) {
    var ok = vfs.delete(absPath);
    if (ok && typeof scheduleRootSave === 'function') scheduleRootSave();
    return ok;
  }
  return vfsRemove(absPath, '/', false);
}
function entReadInputs(prog, files, sess, io, opts) {
  opts = opts || {};
  var items = [], code = 0;
  var list = files && files.length ? files : ['-'];
  list.forEach(function (f) {
    if (f === '-') {
      var text = io.stdin || '';
      items.push({ name: '-', text: text, bytes: enc(text) });
      return;
    }
    var st = entStat(f, sess.cwd);
    if (!st) {
      var lst = entLstat(f, sess.cwd);
      io.writeErr(prog + ': ' + f + ': ' +
        (lst && lst.type === 'link' ? 'No such file or directory (broken link)'
                                    : 'No such file or directory') + '\n');
      code = opts.errorCode || 1;
      return;
    }
    if (st.type === 'dir' && !opts.allowDir) {
      io.writeErr(prog + ': ' + f + ': Is a directory\n');
      code = opts.errorCode || 1;
      return;
    }
    if (!entCan(sess, st, 4)) {
      entDeny(prog, f, io);
      code = opts.errorCode || 1;
      return;
    }
    var bytes = entRead(f, sess.cwd);
    if (bytes == null) {
      io.writeErr(prog + ': ' + f + ': No such file or directory\n');
      code = opts.errorCode || 1;
      return;
    }
    items.push({ name: f, text: dec(bytes), bytes: bytes, stat: st });
  });
  return { items: items, code: code };
}

/* ---------------- option parsing ---------------- */
/* def: {bool:'rfv', val:'n', long:{recursive:'r','max-depth':'=maxDepth'},
 *       helpH:true, negNum:true, stopAtFirstPos:true}
 * Long target '=name' means a value option stored as opts.name; a
 * single char target maps to that short option. Returns
 * {opts:{},pos:[],help:bool,err:code|null}. */
function entArgs(prog, args, io, usage, def) {
  def = def || {};
  var boolSet = def.bool || '', valSet = def.val || '';
  var longs = def.long || {};
  var opts = {}, pos = [], i = 0, noMore = false;
  function fail(msg) {
    io.writeErr(prog + ': ' + msg + '\n');
    io.writeErr("Try '" + prog + " --help' for more information.\n");
    return { opts: opts, pos: pos, help: false, err: 2 };
  }
  while (i < args.length) {
    var a = String(args[i]);
    if (noMore || a === '-' || a.charAt(0) !== '-' || a === '') {
      pos.push(a); i++;
      if (def.stopAtFirstPos) {
        while (i < args.length) pos.push(String(args[i++]));
      }
      continue;
    }
    if (a === '--') { noMore = true; i++; continue; }
    if (a === '--help') { io.write(usage + '\n'); return { opts: opts, pos: pos, help: true, err: null }; }
    if (def.negNum && /^-\d+(\.\d+)?$/.test(a)) { pos.push(a); i++; continue; }
    if (a.indexOf('--') === 0) {
      var body = a.slice(2), eq = body.indexOf('=');
      var lname = eq >= 0 ? body.slice(0, eq) : body;
      var lval = eq >= 0 ? body.slice(eq + 1) : null;
      var target = longs[lname];
      if (target == null) return fail("unrecognized option '--" + lname + "'");
      if (target.charAt(0) === '!') {
        opts[target.slice(1)] = true;
      } else if (target.charAt(0) === '=') {
        if (lval == null) {
          if (i + 1 >= args.length) return fail("option '--" + lname + "' requires an argument");
          lval = String(args[++i]);
        }
        opts[target.slice(1)] = lval;
      } else if (valSet.indexOf(target) >= 0) {
        if (lval == null) {
          if (i + 1 >= args.length) return fail("option '--" + lname + "' requires an argument");
          lval = String(args[++i]);
        }
        (opts[target] = opts[target] || []).push(lval);
      } else {
        if (lval != null) return fail("option '--" + lname + "' doesn't allow an argument");
        opts[target] = true;
      }
      i++;
      continue;
    }
    /* short cluster */
    var cluster = a.slice(1), consumedNext = false;
    for (var j = 0; j < cluster.length; j++) {
      var c = cluster.charAt(j);
      if (c === 'h' && def.helpH && boolSet.indexOf('h') < 0 &&
          valSet.indexOf('h') < 0) {
        io.write(usage + '\n');
        return { opts: opts, pos: pos, help: true, err: null };
      }
      if (boolSet.indexOf(c) >= 0) { opts[c] = true; continue; }
      if (valSet.indexOf(c) >= 0) {
        var rest = cluster.slice(j + 1);
        if (rest.charAt(0) === '=') rest = rest.slice(1);
        if (!rest) {
          if (i + 1 >= args.length) {
            return fail("option requires an argument -- '" + c + "'");
          }
          rest = String(args[i + 1]);
          consumedNext = true;
        }
        (opts[c] = opts[c] || []).push(rest);
        break;
      }
      return fail("invalid option -- '" + c + "'");
    }
    i += consumedNext ? 2 : 1;
  }
  return { opts: opts, pos: pos, help: false, err: null };
}
function entOptVal(opts, c, dflt) {
  var v = opts[c];
  if (Array.isArray(v)) return v.length ? v[v.length - 1] : dflt;
  return v == null ? dflt : v;
}

/* ---------------- small shared helpers ---------------- */
function entQuote(s) {
  s = String(s);
  if (/^[A-Za-z0-9_@%+=:,.\/-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}
function entRunArgv(argv, sess, io, stdinOverride) {
  var io2 = { stdin: stdinOverride == null ? (io.stdin || '') : stdinOverride,
              tty: io.tty, write: io.write, writeErr: io.writeErr,
              readKey: io.readKey, term: io.term };
  if (typeof runShell === 'function') {
    return Promise.resolve(runShell(argv.map(entQuote).join(' '), sess, io2));
  }
  if (typeof BUILTINS !== 'undefined' && BUILTINS[argv[0]]) {
    return Promise.resolve(BUILTINS[argv[0]](argv.slice(1), sess, io2));
  }
  if (PROGRAMS[argv[0]]) {
    return Promise.resolve(PROGRAMS[argv[0]](argv.slice(1), sess, io2));
  }
  io.writeErr(argv[0] + ': command not found\n');
  return Promise.resolve(127);
}
function entReadKey(io, timeoutMs) {
  if (io && typeof io.readKey === 'function') return io.readKey(timeoutMs);
  if (typeof readKey === 'function') return readKey(io, timeoutMs);
  return sleepMs(timeoutMs || 0).then(function () { return null; });
}
function entTermSize(io, sess) {
  var term = (io && io.term) || (typeof terminal !== 'undefined' ? terminal : null);
  var cols = (term && (term.cols || term.columns)) ||
             Number(sess && sess.vars && sess.vars.COLUMNS) || 80;
  var rows = (term && term.rows) ||
             Number(sess && sess.vars && sess.vars.LINES) || 24;
  return { cols: Math.max(20, cols), rows: Math.max(5, rows) };
}
function entParseSize(s) {
  var m = String(s == null ? '' : s).trim()
    .match(/^([+-]?[0-9]*\.?[0-9]+)\s*([a-zA-Z]{0,2})$/);
  if (!m) return null;
  var mult = { '': 1, c: 1, w: 2, b: 512, k: 1024, K: 1024, KB: 1000,
               M: 1048576, MB: 1000000, G: 1073741824, GB: 1000000000,
               T: 1099511627776, TB: 1000000000000 }[m[2]];
  if (mult == null) return null;
  return Math.round(parseFloat(m[1]) * mult);
}
function entHuman(n, si) {
  var base = si ? 1000 : 1024;
  if (Math.abs(n) < base) return String(n);
  var units = si ? 'kMGTPE' : 'KMGTPE', v = n, u = -1;
  while (Math.abs(v) >= base && u < units.length - 1) { v /= base; u++; }
  var s = v >= 100 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, '');
  return s + units.charAt(u);
}
function entModeString(st) {
  var typeChar = { dir: 'd', link: 'l', file: '-', dev: 'c' }[st.type] || '-';
  if (st.rawType === 'dev') typeChar = 'c';
  var mode = st.mode || 0, out = typeChar;
  var bits = [0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001];
  for (var i = 0; i < 9; i++) {
    var ch = (mode & bits[i]) ? 'rwxrwxrwx'.charAt(i) : '-';
    if (i === 2 && (mode & 0o4000)) ch = (mode & 0o100) ? 's' : 'S';
    if (i === 5 && (mode & 0o2000)) ch = (mode & 0o010) ? 's' : 'S';
    if (i === 8 && (mode & 0o1000)) ch = (mode & 0o001) ? 't' : 'T';
    out += ch;
  }
  return out;
}
function entPad(s, width, right) {
  s = String(s);
  if (s.length >= width) return s;
  var fill = ' '.repeat(width - s.length);
  return right ? s + fill : fill + s;
}
var ENT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function entDateShort(ms) {
  var d = new Date(ms || Date.now());
  var now = new Date();
  var mon = ENT_MONTHS[d.getMonth()] + ' ' + entPad(d.getDate(), 2);
  if (Math.abs(now - d) > 15552000000) return mon + '  ' + d.getFullYear();
  return mon + ' ' + entPad(d.getHours(), 2).replace(' ', '0') + ':' +
         String(d.getMinutes()).padStart(2, '0');
}
function entSprintf(fmt, args) {
  var ai = 0;
  return String(fmt).replace(/%([-+ 0#]*)(\d+)?(?:\.(\d+))?([diouxXeEfFgGcs%])/g,
    function (whole, flags, width, prec, conv) {
      if (conv === '%') return '%';
      var v = args[ai++];
      var out;
      if (conv === 's') {
        out = v == null ? '' : String(v);
        if (prec != null) out = out.slice(0, Number(prec));
      } else if (conv === 'c') {
        out = typeof v === 'number' ? String.fromCharCode(v)
                                    : String(v == null ? '' : v).charAt(0);
      } else if (conv === 'f' || conv === 'e' || conv === 'E' ||
                 conv === 'g' || conv === 'G') {
        var num = Number(v) || 0;
        var p = prec == null ? 6 : Number(prec);
        if (conv === 'f') out = num.toFixed(p);
        else if (conv === 'e' || conv === 'E') out = num.toExponential(p);
        else {
          out = String(Number(num.toPrecision(p === 0 ? 1 : p)));
          if (out.indexOf('e') >= 0) {
            var parts = out.split('e');
            out = Number(parts[0]).toFixed(Math.max(0, p - 1)) + 'e' +
                  (Number(parts[1]) < 0 ? '-' : '+') +
                  String(Math.abs(Number(parts[1]))).padStart(2, '0');
          }
        }
        if (conv === 'E' || conv === 'G') out = out.toUpperCase();
        if (num >= 0 && flags.indexOf('+') >= 0) out = '+' + out;
        else if (num >= 0 && flags.indexOf(' ') >= 0) out = ' ' + out;
      } else {
        var n = Math.trunc(Number(v) || 0);
        var neg = n < 0;
        var mag = Math.abs(n);
        if (conv === 'd' || conv === 'i' || conv === 'u') out = String(mag);
        else if (conv === 'x' || conv === 'X') out = mag.toString(16);
        else out = mag.toString(8);
        if (conv === 'X') out = out.toUpperCase();
        if (prec != null) out = out.padStart(Number(prec), '0');
        if (flags.indexOf('#') >= 0 && mag !== 0) {
          if (conv === 'x') out = '0x' + out;
          else if (conv === 'X') out = '0X' + out;
          else if (conv === 'o' && out.charAt(0) !== '0') out = '0' + out;
        }
        if (neg && conv !== 'u') out = '-' + out;
        else if (flags.indexOf('+') >= 0 && conv !== 'u') out = '+' + out;
        else if (flags.indexOf(' ') >= 0 && conv !== 'u') out = ' ' + out;
      }
      if (width) {
        var w = Number(width);
        if (flags.indexOf('-') >= 0) out = entPad(out, w, true);
        else if (flags.indexOf('0') >= 0 && prec == null && conv !== 's' &&
                 conv !== 'c') {
          var sign = '';
          if (/^[+-]/.test(out)) { sign = out.charAt(0); out = out.slice(1); }
          else if (/^0[xX]/.test(out)) { sign = out.slice(0, 2); out = out.slice(2); }
          out = sign + out.padStart(Math.max(0, w - sign.length), '0');
        } else out = entPad(out, w, false);
      }
      return out;
    });
}
function entGlobRe(pattern, casei) {
  var out = '^', i = 0, s = String(pattern);
  while (i < s.length) {
    var c = s.charAt(i);
    if (c === '*') { out += '.*'; i++; }
    else if (c === '?') { out += '.'; i++; }
    else if (c === '[') {
      var j = i + 1;
      if (s.charAt(j) === '!' || s.charAt(j) === '^') j++;
      if (s.charAt(j) === ']') j++;
      while (j < s.length && s.charAt(j) !== ']') j++;
      if (j >= s.length) { out += '\\['; i++; }
      else {
        var cls = s.slice(i + 1, j);
        if (cls.charAt(0) === '!') cls = '^' + cls.slice(1);
        out += '[' + cls.replace(/\\/g, '\\\\') + ']';
        i = j + 1;
      }
    } else if (c === '\\' && i + 1 < s.length) {
      out += escRe(s.charAt(i + 1)); i += 2;
    } else { out += escRe(c); i++; }
  }
  return new RegExp(out + '$', casei ? 'i' : '');
}
function entPosixClasses(pattern) {
  return String(pattern)
    .replace(/\[:alpha:\]/g, 'A-Za-z')
    .replace(/\[:digit:\]/g, '0-9')
    .replace(/\[:alnum:\]/g, 'A-Za-z0-9')
    .replace(/\[:upper:\]/g, 'A-Z')
    .replace(/\[:lower:\]/g, 'a-z')
    .replace(/\[:space:\]/g, '\\s')
    .replace(/\[:blank:\]/g, ' \\t')
    .replace(/\[:punct:\]/g, '!-/:-@\\[-`{-~')
    .replace(/\[:xdigit:\]/g, 'A-Fa-f0-9')
    .replace(/\[:cntrl:\]/g, '\\x00-\\x1f\\x7f')
    .replace(/\[:print:\]/g, '\\x20-\\x7e')
    .replace(/\[:graph:\]/g, '\\x21-\\x7e');
}
function entBreToJs(pattern) {
  var s = entPosixClasses(pattern), out = '', i = 0;
  while (i < s.length) {
    var c = s.charAt(i);
    if (c === '\\' && i + 1 < s.length) {
      var n = s.charAt(i + 1);
      if (n === '(' || n === ')' || n === '|' || n === '+' || n === '?') {
        out += n; i += 2;
      } else if (n === '{') {
        var close = s.indexOf('\\}', i + 2);
        if (close > 0 && /^\d+(,\d*)?$/.test(s.slice(i + 2, close))) {
          out += '{' + s.slice(i + 2, close) + '}';
          i = close + 2;
        } else { out += '\\{'; i += 2; }
      } else if (n === '<' || n === '>') { out += '\\b'; i += 2; }
      else if ('123456789bBwWsSdD'.indexOf(n) >= 0) { out += '\\' + n; i += 2; }
      else { out += escRe(n); i += 2; }
    } else if (c === '[') {
      var j = i + 1;
      if (s.charAt(j) === '^') j++;
      if (s.charAt(j) === ']') j++;
      while (j < s.length && s.charAt(j) !== ']') j++;
      out += s.slice(i, Math.min(j + 1, s.length));
      i = j + 1;
    } else if ('()+?|{}'.indexOf(c) >= 0) { out += '\\' + c; i++; }
    else if (c === '^' && i !== 0 && s.charAt(i - 1) !== '(') { out += '\\^'; i++; }
    else if (c === '$' && i !== s.length - 1) { out += '\\$'; i++; }
    else if (c === '*' && (i === 0 || s.charAt(i - 1) === '^')) { out += '\\*'; i++; }
    else { out += c; i++; }
  }
  return out;
}
function entRegex(pattern, opts) {
  opts = opts || {};
  var src;
  if (opts.fixed) src = escRe(String(pattern));
  else if (opts.extended) {
    src = entPosixClasses(pattern)
      .replace(/\\</g, '\\b').replace(/\\>/g, '\\b');
  } else src = entBreToJs(pattern);
  if (opts.word) src = '\\b(?:' + src + ')\\b';
  if (opts.line) src = '^(?:' + src + ')$';
  var flags = (opts.ignoreCase ? 'i' : '') + (opts.global ? 'g' : '');
  return new RegExp(src, flags);
}
function entRangeSet(spec, max) {
  /* "1,3-5,7-" -> Set of 1-based indexes (open end = max or Infinity) */
  var set = {}, list = [];
  String(spec).split(',').forEach(function (part) {
    part = part.trim();
    var m = part.match(/^(\d*)-(\d*)$/);
    if (m && (m[1] || m[2])) {
      var lo = m[1] ? Number(m[1]) : 1;
      var hi = m[2] ? Number(m[2]) : (max == null ? Infinity : max);
      for (var k = lo; k <= Math.min(hi, max == null ? hi : max); k++) {
        if (!set[k]) { set[k] = true; list.push(k); }
      }
      if (hi === Infinity) set.__openFrom = lo;
    } else if (/^\d+$/.test(part)) {
      var v = Number(part);
      if (!set[v]) { set[v] = true; list.push(v); }
    }
  });
  list.sort(function (a, b) { return a - b; });
  return { set: set, list: list,
           has: function (n) {
             return !!set[n] || (set.__openFrom != null && n >= set.__openFrom);
           } };
}
function entBytesToLatin1(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode.apply(null, bytes.slice(i, i + 8192));
  }
  return out;
}
function entConcatBytes(chunks) {
  var total = 0;
  chunks.forEach(function (c) { total += c.length; });
  var out = new Uint8Array(total), off = 0;
  chunks.forEach(function (c) { out.set(c, off); off += c.length; });
  return out;
}
function entStreamTransform(bytes, stream) {
  var writer = stream.writable.getWriter();
  var reader = stream.readable.getReader();
  var chunks = [];
  var writing = writer.write(bytes).then(function () { return writer.close(); });
  function pump() {
    return reader.read().then(function (r) {
      if (r.done) return null;
      chunks.push(r.value);
      return pump();
    });
  }
  return Promise.all([writing, pump()]).then(function () {
    return entConcatBytes(chunks);
  });
}
function entCompress(bytes, format) {
  if (typeof CompressionStream === 'undefined') {
    return Promise.reject(new Error('compression stream API unavailable'));
  }
  return entStreamTransform(bytes, new CompressionStream(format));
}
function entDecompress(bytes, format) {
  if (typeof DecompressionStream === 'undefined') {
    return Promise.reject(new Error('decompression stream API unavailable'));
  }
  return entStreamTransform(bytes, new DecompressionStream(format));
}

/* ---------------- file commands ---------------- */
function entCopyOne(prog, srcDisplay, dstAbs, sess, io, o) {
  /* o: {recursive,preserve,noDeref,update,noClobber,force,verbose,link,symlink} */
  var lst = entLstat(srcDisplay, sess.cwd);
  if (!lst) {
    io.writeErr(prog + ': ' + srcDisplay + ': No such file or directory\n');
    return 1;
  }
  var srcAbs = lst.path;
  if (srcAbs === dstAbs) {
    io.writeErr(prog + ": '" + srcDisplay + "' and '" + dstAbs +
                "' are the same file\n");
    return 1;
  }
  var st = o.noDeref ? lst : entStat(srcAbs);
  if (!st) {
    io.writeErr(prog + ': ' + srcDisplay + ': No such file or directory\n');
    return 1;
  }
  var dstLst = entLstat(dstAbs);
  if (dstLst && o.noClobber) return 0;
  if (dstLst && o.update && dstLst.mtime >= st.mtime) return 0;
  if (st.type === 'dir') {
    if (!o.recursive) {
      io.writeErr(prog + ": -r not specified; omitting directory '" +
                  srcDisplay + "'\n");
      return 1;
    }
    if (dstAbs.indexOf(srcAbs + '/') === 0) {
      io.writeErr(prog + ": cannot copy a directory, '" + srcDisplay +
                  "', into itself, '" + dstAbs + "'\n");
      return 1;
    }
    if (dstLst && dstLst.type !== 'dir') {
      io.writeErr(prog + ': ' + dstAbs + ': Not a directory\n');
      return 1;
    }
    if (!dstLst && !vfsMkdir(dstAbs, '/')) {
      io.writeErr(prog + ': cannot create directory ' + dstAbs + '\n');
      return 1;
    }
    var code = 0;
    (entListNames(srcAbs) || []).forEach(function (name) {
      var rc = entCopyOne(prog, entJoinDisplay(srcDisplay, name),
                          dstAbs + '/' + name, sess, io, o);
      if (rc) code = rc;
    });
    var dn = entRawNode(dstAbs);
    if (dn) {
      dn.mode = o.preserve ? st.mode
        : (st.mode & ~(sess.umask == null ? 0o022 : sess.umask) & 0o777) | 0o700;
      if (o.preserve) { dn.mtime = st.mtime; dn.uid = st.uid; dn.gid = st.gid; }
    }
    if (o.verbose) io.write("'" + srcDisplay + "' -> '" + dstAbs + "'\n");
    return code;
  }
  if (!entCan(sess, st, 4)) return entDeny(prog, srcDisplay, io);
  var parent = entStat(parentPath(dstAbs));
  if (!parent || parent.type !== 'dir') {
    io.writeErr(prog + ': ' + dstAbs + ': No such file or directory\n');
    return 1;
  }
  if (dstLst && dstLst.type === 'dir') {
    io.writeErr(prog + ': ' + dstAbs + ': Is a directory\n');
    return 1;
  }
  if (o.symlink || (o.noDeref && lst.type === 'link')) {
    if (dstLst) entRemoveRaw(dstAbs);
    var target = o.symlink ? srcDisplay : lst.target;
    var ln = node('link', target, 0o777);
    ln.uid = entSessUid(sess); ln.gid = entSessGids(sess)[0] || 0;
    ln.mtime = Date.now();
    vfs.set(dstAbs, ln);
    if (typeof scheduleRootSave === 'function') scheduleRootSave();
    if (o.verbose) io.write("'" + srcDisplay + "' -> '" + dstAbs + "'\n");
    return 0;
  }
  if (o.link) {
    var srcNode = entRawNode(resolveLink(srcAbs) || srcAbs);
    if (!srcNode || srcNode.type !== 'file') {
      io.writeErr(prog + ': ' + srcDisplay + ': cannot hard link\n');
      return 1;
    }
    if (dstLst) entRemoveRaw(dstAbs);
    vfs.set(dstAbs, srcNode);
    if (typeof scheduleRootSave === 'function') scheduleRootSave();
    if (o.verbose) io.write("'" + srcDisplay + "' -> '" + dstAbs + "'\n");
    return 0;
  }
  var data = entRead(srcAbs);
  if (data == null) {
    io.writeErr(prog + ': ' + srcDisplay + ': No such file or directory\n');
    return 1;
  }
  if (!entWriteFile(prog, dstAbs, data, sess, io)) return 1;
  var n = entRawNode(dstAbs);
  if (n) {
    if (!dstLst || o.preserve) {
      n.mode = o.preserve ? st.mode
        : (st.mode & ~(sess.umask == null ? 0o022 : sess.umask));
    }
    if (o.preserve) { n.mtime = st.mtime; n.uid = st.uid; n.gid = st.gid; }
    if (typeof scheduleRootSave === 'function') scheduleRootSave();
  }
  if (o.verbose) io.write("'" + srcDisplay + "' -> '" + dstAbs + "'\n");
  return 0;
}
function entAskYes(io, question) {
  /* Interactive prompts read a line from stdin when piped, else a key. */
  if (io.stdin) {
    var line = String(io.stdin).split('\n')[0];
    io.stdin = String(io.stdin).slice(line.length + 1);
    return Promise.resolve(/^y/i.test(line.trim()));
  }
  if (!io.tty) return Promise.resolve(false);
  io.write(question);
  return entReadKey(io, 0).then(function (key) {
    io.write((key || '') + '\n');
    return key === 'y' || key === 'Y';
  });
}
entReg('cp', async function (args, sess, io) {
  var usage = 'Usage: cp [OPTION]... SOURCE... DEST\n' +
    'Copy SOURCE to DEST, or multiple SOURCEs to directory DEST.\n' +
    '  -r, -R, --recursive  copy directories recursively\n' +
    '  -a, --archive        recursive, preserve mode/owner/time, keep links\n' +
    '  -p, --preserve       preserve mode, ownership and timestamps\n' +
    '  -d, -P               never follow symlinks in SOURCE\n' +
    '  -L                   always follow symlinks in SOURCE\n' +
    '  -f, --force  -i, --interactive  -n, --no-clobber  -u, --update\n' +
    '  -l, --link   hard link instead of copy\n' +
    '  -s, --symbolic-link  symlink instead of copy\n' +
    '  -t DIR       copy all SOURCEs into DIR\n' +
    '  -v, --verbose';
  var p = entArgs('cp', args, io, usage, {
    bool: 'rRapdPLfinulsv',
    val: 't',
    long: { recursive: 'r', archive: 'a', preserve: 'p', force: 'f',
            interactive: 'i', 'no-clobber': 'n', update: 'u', link: 'l',
            'symbolic-link': 's', verbose: 'v', 'target-directory': 't' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var o = { recursive: !!(p.opts.r || p.opts.R || p.opts.a),
            preserve: !!(p.opts.p || p.opts.a),
            noDeref: !!(p.opts.d || p.opts.P || p.opts.a) && !p.opts.L,
            update: !!p.opts.u, noClobber: !!p.opts.n,
            verbose: !!p.opts.v, link: !!p.opts.l, symlink: !!p.opts.s };
  var sources = p.pos.slice(), dest = null;
  if (p.opts.t) dest = entOptVal(p.opts, 't');
  else {
    if (sources.length < 2) {
      io.writeErr('cp: missing file operand\n');
      return 1;
    }
    dest = sources.pop();
  }
  if (!sources.length) { io.writeErr('cp: missing file operand\n'); return 1; }
  var destAbs = normPath(dest, sess.cwd);
  var destStat = entStat(destAbs);
  var destIsDir = !!(destStat && destStat.type === 'dir');
  if (sources.length > 1 && !destIsDir) {
    io.writeErr("cp: target '" + dest + "' is not a directory\n");
    return 1;
  }
  var code = 0;
  for (var i = 0; i < sources.length; i++) {
    var src = sources[i];
    var target = destIsDir
      ? (destAbs === '/' ? '' : destAbs) + '/' + baseName(normPath(src, sess.cwd))
      : destAbs;
    if (p.opts.i && entLstat(target) && !o.noClobber) {
      var yes = await entAskYes(io, "cp: overwrite '" + target + "'? ");
      if (!yes) continue;
    }
    var rc = entCopyOne('cp', src, target, sess, io, o);
    if (rc) code = rc;
  }
  return code;
}, true);
entReg('mv', async function (args, sess, io) {
  var usage = 'Usage: mv [OPTION]... SOURCE... DEST\n' +
    'Rename SOURCE to DEST, or move SOURCEs into directory DEST.\n' +
    '  -f, --force  -i, --interactive  -n, --no-clobber\n' +
    '  -u, --update  -v, --verbose  -t DIR  move into DIR';
  var p = entArgs('mv', args, io, usage, {
    bool: 'finuv', val: 't',
    long: { force: 'f', interactive: 'i', 'no-clobber': 'n', update: 'u',
            verbose: 'v', 'target-directory': 't' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var sources = p.pos.slice(), dest = null;
  if (p.opts.t) dest = entOptVal(p.opts, 't');
  else {
    if (sources.length < 2) { io.writeErr('mv: missing file operand\n'); return 1; }
    dest = sources.pop();
  }
  if (!sources.length) { io.writeErr('mv: missing file operand\n'); return 1; }
  var destAbs = normPath(dest, sess.cwd);
  var destStat = entStat(destAbs);
  var destIsDir = !!(destStat && destStat.type === 'dir');
  if (sources.length > 1 && !destIsDir) {
    io.writeErr("mv: target '" + dest + "' is not a directory\n");
    return 1;
  }
  var code = 0;
  for (var i = 0; i < sources.length; i++) {
    var src = sources[i];
    var srcAbs = normPath(src, sess.cwd);
    var lst = entLstat(srcAbs);
    if (!lst) {
      io.writeErr('mv: ' + src + ': No such file or directory\n');
      code = 1; continue;
    }
    var target = destIsDir
      ? (destAbs === '/' ? '' : destAbs) + '/' + baseName(srcAbs) : destAbs;
    if (target === srcAbs) {
      io.writeErr("mv: '" + src + "' and '" + target + "' are the same file\n");
      code = 1; continue;
    }
    if (lst.type === 'dir' && target.indexOf(srcAbs + '/') === 0) {
      io.writeErr("mv: cannot move '" + src + "' to a subdirectory of itself\n");
      code = 1; continue;
    }
    var srcParent = entStat(parentPath(srcAbs));
    var dstParent = entStat(parentPath(target));
    if (!dstParent || dstParent.type !== 'dir') {
      io.writeErr('mv: ' + target + ': No such file or directory\n');
      code = 1; continue;
    }
    if ((srcParent && !entCan(sess, srcParent, 3)) ||
        !entCan(sess, dstParent, 3)) {
      entDeny('mv', src, io); code = 1; continue;
    }
    var dstLst = entLstat(target);
    if (dstLst && p.opts.n) continue;
    if (dstLst && p.opts.u && dstLst.mtime >= lst.mtime) continue;
    if (dstLst && dstLst.type === 'dir' && lst.type !== 'dir') {
      io.writeErr('mv: ' + target + ': Is a directory\n'); code = 1; continue;
    }
    if (dstLst && lst.type === 'dir' && dstLst.type === 'dir' &&
        (entListNames(target) || []).length) {
      io.writeErr('mv: ' + target + ': Directory not empty\n');
      code = 1; continue;
    }
    if (dstLst && p.opts.i) {
      var yes = await entAskYes(io, "mv: overwrite '" + target + "'? ");
      if (!yes) continue;
    }
    /* Move node objects so links, hard links and metadata survive. */
    var keys = [];
    vfs.forEach(function (_n, key) {
      if (key === srcAbs || key.indexOf(srcAbs + '/') === 0) keys.push(key);
    });
    if (keys.length) {
      if (dstLst) {
        var dk = [];
        vfs.forEach(function (_n, key) {
          if (key === target || key.indexOf(target + '/') === 0) dk.push(key);
        });
        dk.forEach(function (k) { vfs.delete(k); });
      }
      var moved = keys.map(function (k) {
        return { from: k, to: target + k.slice(srcAbs.length), n: vfs.get(k) };
      });
      keys.forEach(function (k) { vfs.delete(k); });
      moved.forEach(function (m) { vfs.set(m.to, m.n); });
      if (typeof scheduleRootSave === 'function') scheduleRootSave();
    } else {
      var rc = entCopyOne('mv', src, target, sess, io,
                          { recursive: true, preserve: true, noDeref: true });
      if (rc) { code = rc; continue; }
      vfsRemove(srcAbs, '/', true);
    }
    if (p.opts.v) io.write("renamed '" + src + "' -> '" + target + "'\n");
  }
  return code;
}, true);
entReg('rm', async function (args, sess, io) {
  var usage = 'Usage: rm [OPTION]... FILE...\n' +
    'Remove FILEs. Directories need -r.\n' +
    '  -r, -R, --recursive  -f, --force  -i  prompt before each removal\n' +
    '  -I  prompt once for many files  -d, --dir  remove empty directories\n' +
    '  -v, --verbose  --preserve-root (default)  --no-preserve-root';
  var p = entArgs('rm', args, io, usage, {
    bool: 'rRfiIdv',
    long: { recursive: 'r', force: 'f', dir: 'd', verbose: 'v',
            'preserve-root': '!preserveRoot',
            'no-preserve-root': '!noPreserveRoot' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) {
    if (p.opts.f) return 0;
    io.writeErr('rm: missing operand\n');
    return 1;
  }
  var recursive = !!(p.opts.r || p.opts.R);
  if (p.opts.I && (recursive || p.pos.length > 3) && io.tty) {
    var okAll = await entAskYes(io, 'rm: remove ' + p.pos.length +
                                ' arguments? ');
    if (!okAll) return 0;
  }
  var code = 0;
  for (var i = 0; i < p.pos.length; i++) {
    var f = p.pos[i], abs = normPath(f, sess.cwd);
    if (abs === '/' && !p.opts.noPreserveRoot) {
      io.writeErr("rm: it is dangerous to operate recursively on '/'\n" +
                  'rm: use --no-preserve-root to override this failsafe\n');
      code = 1; continue;
    }
    if (f === '.' || f === '..' || /\/\.\.?$/.test(f)) {
      io.writeErr("rm: refusing to remove '.' or '..' directory: skipping '" +
                  f + "'\n");
      code = 1; continue;
    }
    var lst = entLstat(abs);
    if (!lst) {
      if (!p.opts.f) {
        io.writeErr('rm: ' + f + ': No such file or directory\n');
        code = 1;
      }
      continue;
    }
    var parent = entStat(parentPath(abs));
    if (parent && !entCan(sess, parent, 3)) {
      entDeny('rm', f, io); code = 1; continue;
    }
    if (lst.type === 'dir' && !recursive && !p.opts.d) {
      io.writeErr('rm: ' + f + ': Is a directory\n');
      code = 1; continue;
    }
    if (p.opts.i) {
      var yes = await entAskYes(io, "rm: remove " +
        (lst.type === 'dir' ? 'directory' : 'file') + " '" + f + "'? ");
      if (!yes) continue;
    }
    var entries = lst.type === 'dir' && recursive
      ? entWalk(f, sess, {}).reverse() : [{ display: f, path: abs, lstat: lst }];
    var failed = false;
    entries.forEach(function (e) {
      if (!entRemoveRaw(e.path)) failed = true;
      else if (p.opts.v) io.write("removed '" + e.display + "'\n");
    });
    if (failed) {
      io.writeErr('rm: ' + f + ': Directory not empty\n');
      code = 1;
    }
  }
  return code;
}, true);
entReg('mkdir', function (args, sess, io) {
  var usage = 'Usage: mkdir [OPTION]... DIRECTORY...\n' +
    '  -p, --parents  make parent directories as needed\n' +
    '  -m MODE  set mode (octal)  -v, --verbose';
  var p = entArgs('mkdir', args, io, usage, {
    bool: 'pv', val: 'm',
    long: { parents: 'p', verbose: 'v', mode: 'm' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) { io.writeErr('mkdir: missing operand\n'); return 1; }
  var mode = p.opts.m ? parseInt(entOptVal(p.opts, 'm'), 8) : null;
  if (p.opts.m && isNaN(mode)) {
    io.writeErr('mkdir: invalid mode: ' + entOptVal(p.opts, 'm') + '\n');
    return 1;
  }
  var code = 0;
  p.pos.forEach(function (d) {
    var abs = normPath(d, sess.cwd);
    if (entLstat(abs)) {
      if (!p.opts.p || entStat(abs).type !== 'dir') {
        io.writeErr('mkdir: ' + d + ': File exists\n'); code = 1;
      }
      return;
    }
    var parts = abs.split('/').filter(Boolean), cur = '', made = [];
    var chain = p.opts.p ? parts : parts.slice(-1);
    if (!p.opts.p) cur = parentPath(abs) === '/' ? '' : parentPath(abs);
    var parent = entStat(parentPath(abs));
    if (!p.opts.p && (!parent || parent.type !== 'dir')) {
      io.writeErr('mkdir: ' + d + ': No such file or directory\n');
      code = 1; return;
    }
    if (parent && !p.opts.p && !entCan(sess, parent, 3)) {
      entDeny('mkdir', d, io); code = 1; return;
    }
    chain.forEach(function (seg) {
      cur += '/' + seg;
      if (!entLstat(cur)) {
        if (vfsMkdir(cur, '/')) {
          made.push(cur);
          var n = entRawNode(cur);
          if (n) {
            n.uid = entSessUid(sess); n.gid = entSessGids(sess)[0] || 0;
            n.mode = mode != null && cur === abs ? mode
              : (0o777 & ~(sess.umask == null ? 0o022 : sess.umask));
          }
        }
      }
    });
    if (!entLstat(abs)) {
      io.writeErr('mkdir: ' + d + ': cannot create directory\n');
      code = 1; return;
    }
    if (p.opts.v) {
      made.forEach(function (m) { io.write("mkdir: created directory '" + m + "'\n"); });
    }
  });
  return code;
}, true);
entReg('rmdir', function (args, sess, io) {
  var usage = 'Usage: rmdir [OPTION]... DIRECTORY...\n' +
    '  -p, --parents  remove DIRECTORY and its empty ancestors\n' +
    '  -v, --verbose  --ignore-fail-on-non-empty';
  var p = entArgs('rmdir', args, io, usage, {
    bool: 'pv',
    long: { parents: 'p', verbose: 'v',
            'ignore-fail-on-non-empty': '!ignoreNonEmpty' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) { io.writeErr('rmdir: missing operand\n'); return 1; }
  var code = 0;
  p.pos.forEach(function (d) {
    var abs = normPath(d, sess.cwd);
    var targets = [abs];
    if (p.opts.p) {
      var cur = parentPath(abs);
      while (cur !== '/') { targets.push(cur); cur = parentPath(cur); }
    }
    targets.forEach(function (t) {
      var lst = entLstat(t);
      if (!lst) {
        io.writeErr('rmdir: ' + t + ': No such file or directory\n');
        code = 1; return;
      }
      if (lst.type !== 'dir') {
        io.writeErr('rmdir: ' + t + ': Not a directory\n');
        code = 1; return;
      }
      if ((entListNames(t) || []).length) {
        if (!p.opts.ignoreNonEmpty) {
          io.writeErr('rmdir: ' + t + ': Directory not empty\n');
          code = 1;
        }
        return;
      }
      if (!entRemoveRaw(t)) { code = 1; return; }
      if (p.opts.v) io.write("rmdir: removing directory, '" + t + "'\n");
    });
  });
  return code;
}, true);
function entParseDateSpec(s) {
  s = String(s).trim();
  if (s.charAt(0) === '@') {
    var epoch = Number(s.slice(1));
    return isNaN(epoch) ? null : epoch * 1000;
  }
  var lower = s.toLowerCase();
  var now = new Date();
  if (lower === 'now') return now.getTime();
  if (lower === 'today') { now.setHours(0, 0, 0, 0); return now.getTime(); }
  if (lower === 'tomorrow') return now.getTime() + 86400000;
  if (lower === 'yesterday') return now.getTime() - 86400000;
  var rel = lower.match(/^([+-]\d+)\s*(second|minute|hour|day|week)s?$/);
  if (rel) {
    var mult = { second: 1000, minute: 60000, hour: 3600000,
                 day: 86400000, week: 604800000 }[rel[2]];
    return now.getTime() + Number(rel[1]) * mult;
  }
  var iso = s.replace(' ', 'T');
  var t = Date.parse(iso);
  if (!isNaN(t)) return t;
  t = Date.parse(s);
  return isNaN(t) ? null : t;
}
entReg('touch', function (args, sess, io) {
  var usage = 'Usage: touch [OPTION]... FILE...\n' +
    'Update timestamps, creating FILEs that do not exist.\n' +
    '  -a  access time only (this VFS keeps mtime only)\n' +
    '  -m  modification time only  -c, --no-create\n' +
    '  -d DATE, --date=DATE  -t [[CC]YY]MMDDhhmm[.ss]\n' +
    '  -r FILE, --reference=FILE  use FILE timestamps';
  var p = entArgs('touch', args, io, usage, {
    bool: 'amc', val: 'dtr',
    long: { 'no-create': 'c', date: 'd', reference: 'r' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) { io.writeErr('touch: missing file operand\n'); return 1; }
  var when = Date.now();
  if (p.opts.r) {
    var ref = entStat(entOptVal(p.opts, 'r'), sess.cwd);
    if (!ref) {
      io.writeErr('touch: ' + entOptVal(p.opts, 'r') +
                  ': No such file or directory\n');
      return 1;
    }
    when = ref.mtime;
  } else if (p.opts.d) {
    when = entParseDateSpec(entOptVal(p.opts, 'd'));
    if (when == null) {
      io.writeErr('touch: invalid date format: ' + entOptVal(p.opts, 'd') + '\n');
      return 1;
    }
  } else if (p.opts.t) {
    var m = String(entOptVal(p.opts, 't'))
      .match(/^(?:(\d{2})(\d{2})|(\d{2}))?(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{2}))?$/);
    if (!m) { io.writeErr('touch: invalid date format\n'); return 1; }
    var year = m[1] ? Number(m[1]) * 100 + Number(m[2])
      : m[3] ? (Number(m[3]) >= 69 ? 1900 : 2000) + Number(m[3])
      : new Date().getFullYear();
    when = new Date(year, Number(m[4]) - 1, Number(m[5]), Number(m[6]),
                    Number(m[7]), Number(m[8] || 0)).getTime();
  }
  var code = 0;
  p.pos.forEach(function (f) {
    var abs = normPath(f, sess.cwd);
    var lst = entLstat(abs);
    if (lst && lst.type === 'link') {
      var resolved = resolveLink(abs);
      lst = resolved ? entLstat(resolved) : null;
      if (lst) abs = resolved;
    }
    if (lst) {
      if (!entCan(sess, lst, 2) && entSessUid(sess) !== lst.uid) {
        entDeny('touch', f, io); code = 1; return;
      }
      var n = entRawNode(abs);
      if (n) n.mtime = when;
      if (typeof scheduleRootSave === 'function') scheduleRootSave();
      return;
    }
    if (p.opts.c) return;
    if (!entWriteFile('touch', abs, '', sess, io)) { code = 1; return; }
    var nn = entRawNode(abs);
    if (nn) nn.mtime = when;
  });
  return code;
}, true);
entReg('ln', function (args, sess, io) {
  var usage = 'Usage: ln [OPTION]... TARGET LINK_NAME\n' +
    '       ln [OPTION]... TARGET... DIRECTORY\n' +
    '  -s, --symbolic  make symbolic links instead of hard links\n' +
    '  -f, --force  -n, --no-dereference  -v, --verbose\n' +
    '  -t DIRECTORY  create links in DIRECTORY\n' +
    'Hard links share one VFS node; symlinks store the target as given.';
  var p = entArgs('ln', args, io, usage, {
    bool: 'sfnv', val: 't',
    long: { symbolic: 's', force: 'f', 'no-dereference': 'n',
            verbose: 'v', 'target-directory': 't' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var targets = p.pos.slice(), destDir = null, linkName = null;
  if (p.opts.t) destDir = entOptVal(p.opts, 't');
  else if (targets.length === 1) linkName = baseName(normPath(targets[0], sess.cwd));
  else if (targets.length >= 2) {
    var last = targets[targets.length - 1];
    var lastStat = entStat(last, sess.cwd);
    if (targets.length > 2 || (lastStat && lastStat.type === 'dir' && !p.opts.n)) {
      destDir = targets.pop();
    } else linkName = targets.pop();
  }
  if (!targets.length) { io.writeErr('ln: missing file operand\n'); return 1; }
  var code = 0;
  targets.forEach(function (target) {
    var destDisplay = destDir
      ? entJoinDisplay(destDir, baseName(normPath(target, sess.cwd)))
      : linkName;
    var destAbs = normPath(destDisplay, sess.cwd);
    var parent = entStat(parentPath(destAbs));
    if (!parent || parent.type !== 'dir') {
      io.writeErr('ln: ' + destDisplay + ': No such file or directory\n');
      code = 1; return;
    }
    if (!entCan(sess, parent, 3)) { entDeny('ln', destDisplay, io); code = 1; return; }
    var existing = entLstat(destAbs);
    if (existing) {
      if (!p.opts.f) {
        io.writeErr("ln: failed to create " +
          (p.opts.s ? 'symbolic link' : 'hard link') + " '" + destDisplay +
          "': File exists\n");
        code = 1; return;
      }
      if (existing.type === 'dir') {
        io.writeErr('ln: ' + destDisplay + ': Is a directory\n');
        code = 1; return;
      }
      entRemoveRaw(destAbs);
    }
    if (p.opts.s) {
      var n = node('link', target, 0o777);
      n.uid = entSessUid(sess); n.gid = entSessGids(sess)[0] || 0;
      n.mtime = Date.now();
      vfs.set(destAbs, n);
    } else {
      var srcAbs = normPath(target, sess.cwd);
      var srcNode = entRawNode(srcAbs);
      var srcStat = entStat(srcAbs);
      if (!srcStat) {
        io.writeErr('ln: ' + target + ': No such file or directory\n');
        code = 1; return;
      }
      if (srcStat.type === 'dir') {
        io.writeErr('ln: ' + target + ': hard link not allowed for directory\n');
        code = 1; return;
      }
      if (!srcNode || srcNode.type === 'link') {
        srcNode = entRawNode(resolveLink(srcAbs) || srcAbs);
      }
      if (!srcNode) {
        io.writeErr('ln: ' + target + ': cannot hard link\n');
        code = 1; return;
      }
      vfs.set(destAbs, srcNode);
    }
    if (typeof scheduleRootSave === 'function') scheduleRootSave();
    if (p.opts.v) io.write("'" + destDisplay + "' -> '" + target + "'\n");
  });
  return code;
}, true);
function entApplyChmod(spec, mode, isDir) {
  if (/^[0-7]{1,4}$/.test(spec)) return parseInt(spec, 8) & 0o7777;
  var result = mode, ok = true;
  spec.split(',').forEach(function (clause) {
    var m = clause.match(/^([ugoa]*)([+\-=])([rwxXstugo]*)$/);
    if (!m) { ok = false; return; }
    var who = m[1] || 'a', op = m[2], perms = m[3];
    var bits = 0;
    if (perms.indexOf('r') >= 0) bits |= 0o444;
    if (perms.indexOf('w') >= 0) bits |= 0o222;
    if (perms.indexOf('x') >= 0) bits |= 0o111;
    if (perms.indexOf('X') >= 0 && (isDir || (mode & 0o111))) bits |= 0o111;
    ['u', 'g', 'o'].forEach(function (src) {
      if (perms.indexOf(src) >= 0 && 'rwx'.indexOf(src) < 0) {
        var shift = src === 'u' ? 6 : src === 'g' ? 3 : 0;
        var srcBits = (mode >> shift) & 7;
        bits |= srcBits << 6 | srcBits << 3 | srcBits;
      }
    });
    var mask = 0;
    if (who.indexOf('a') >= 0) mask = 0o777;
    else {
      if (who.indexOf('u') >= 0) mask |= 0o700;
      if (who.indexOf('g') >= 0) mask |= 0o070;
      if (who.indexOf('o') >= 0) mask |= 0o007;
    }
    bits &= mask;
    if (perms.indexOf('s') >= 0) {
      if (who.indexOf('u') >= 0 || who.indexOf('a') >= 0) bits |= 0o4000;
      if (who.indexOf('g') >= 0 || who.indexOf('a') >= 0) bits |= 0o2000;
    }
    if (perms.indexOf('t') >= 0) bits |= 0o1000;
    if (op === '+') result |= bits;
    else if (op === '-') result &= ~bits;
    else result = (result & ~mask & ~0o7000) | bits |
      (perms.indexOf('s') >= 0 || perms.indexOf('t') >= 0 ? 0 : result & 0o7000);
  });
  return ok ? result & 0o7777 : null;
}
entReg('chmod', function (args, sess, io) {
  var usage = 'Usage: chmod [OPTION]... MODE FILE...\n' +
    'MODE is octal (755) or symbolic ([ugoa][+-=][rwxXst]...).\n' +
    '  -R, --recursive  -v, --verbose  -c, --changes\n' +
    '  --reference=FILE  use FILE mode';
  var p = entArgs('chmod', args, io, usage, {
    bool: 'Rvc',
    long: { recursive: 'R', verbose: 'v', changes: 'c',
            reference: '=reference' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var spec = null, files = p.pos.slice();
  if (p.opts.reference) {
    var ref = entStat(p.opts.reference, sess.cwd);
    if (!ref) {
      io.writeErr('chmod: ' + p.opts.reference + ': No such file or directory\n');
      return 1;
    }
    spec = (ref.mode & 0o7777).toString(8);
  } else {
    if (files.length < 2) {
      io.writeErr('chmod: missing operand\n');
      return 1;
    }
    spec = files.shift();
  }
  if (!files.length) { io.writeErr('chmod: missing operand\n'); return 1; }
  var code = 0, uid = entSessUid(sess);
  files.forEach(function (f) {
    var entries = p.opts.R ? entWalk(f, sess, { errors: [] })
                           : [{ display: f, path: normPath(f, sess.cwd),
                                lstat: entLstat(f, sess.cwd) }];
    if (!entries.length || !entries[0].lstat) {
      io.writeErr('chmod: ' + f + ': No such file or directory\n');
      code = 1; return;
    }
    entries.forEach(function (e) {
      var target = e.lstat.type === 'link'
        ? resolveLink(e.path) : e.path;
      var n = target ? entRawNode(target) : null;
      var st = target ? entLstat(target) : null;
      if (!n || !st) {
        io.writeErr('chmod: ' + e.display + ': No such file or directory\n');
        code = 1; return;
      }
      if (uid !== 0 && st.uid !== uid) {
        io.writeErr('chmod: changing permissions of ' + e.display +
                    ': Operation not permitted\n');
        code = 1; return;
      }
      var next = entApplyChmod(spec, st.mode, st.type === 'dir');
      if (next == null) {
        io.writeErr('chmod: invalid mode: ' + spec + '\n');
        code = 1; return;
      }
      var changed = next !== st.mode;
      n.mode = next;
      n.mtime = Date.now();
      if (p.opts.v || (p.opts.c && changed)) {
        io.write('mode of ' + e.display + ' changed to ' +
                 next.toString(8).padStart(4, '0') + '\n');
      }
    });
  });
  if (typeof scheduleRootSave === 'function') scheduleRootSave();
  return code;
}, true);
entReg('chown', function (args, sess, io) {
  var usage = 'Usage: chown [OPTION]... [OWNER][:[GROUP]] FILE...\n' +
    'OWNER/GROUP may be names from USERS/GROUPS or numeric ids.\n' +
    '  -R, --recursive  -h, --no-dereference  -v, --verbose\n' +
    '  --reference=FILE  use FILE owner and group';
  var p = entArgs('chown', args, io, usage, {
    bool: 'Rhv',
    long: { recursive: 'R', 'no-dereference': 'h', verbose: 'v',
            reference: '=reference' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var files = p.pos.slice(), newUid = null, newGid = null;
  if (p.opts.reference) {
    var ref = entStat(p.opts.reference, sess.cwd);
    if (!ref) {
      io.writeErr('chown: ' + p.opts.reference + ': No such file or directory\n');
      return 1;
    }
    newUid = ref.uid; newGid = ref.gid;
  } else {
    if (files.length < 2) { io.writeErr('chown: missing operand\n'); return 1; }
    var spec = files.shift();
    var parts = spec.split(/[:.]/);
    if (parts[0]) {
      var u = entLookupUser(parts[0]);
      if (!u || (!/^\d+$/.test(parts[0]) && u.name !== parts[0])) {
        io.writeErr('chown: invalid user: ' + parts[0] + '\n');
        return 1;
      }
      newUid = u.uid;
      if (parts.length > 1 && parts[1] === '' && spec.indexOf(':') >= 0) {
        newGid = u.gid;
      }
    }
    if (parts.length > 1 && parts[1]) {
      var g = entLookupGroup(parts[1]);
      if (!g || (!/^\d+$/.test(parts[1]) && g.name !== parts[1])) {
        io.writeErr('chown: invalid group: ' + parts[1] + '\n');
        return 1;
      }
      newGid = g.gid;
    }
    if (newUid == null && newGid == null) {
      io.writeErr('chown: missing owner\n');
      return 1;
    }
  }
  var code = 0, uid = entSessUid(sess), gids = entSessGids(sess);
  files.forEach(function (f) {
    var entries = p.opts.R ? entWalk(f, sess, { errors: [] })
                           : [{ display: f, path: normPath(f, sess.cwd),
                                lstat: entLstat(f, sess.cwd) }];
    if (!entries.length || !entries[0].lstat) {
      io.writeErr('chown: ' + f + ': No such file or directory\n');
      code = 1; return;
    }
    entries.forEach(function (e) {
      var target = (!p.opts.h && e.lstat.type === 'link')
        ? resolveLink(e.path) : e.path;
      var n = target ? entRawNode(target) : null;
      var st = target ? entLstat(target) : null;
      if (!n || !st) {
        io.writeErr('chown: ' + e.display + ': No such file or directory\n');
        code = 1; return;
      }
      if (uid !== 0) {
        var ownerOk = st.uid === uid &&
          (newUid == null || newUid === uid) &&
          (newGid == null || gids.indexOf(newGid) >= 0);
        if (!ownerOk) {
          io.writeErr('chown: changing ownership of ' + e.display +
                      ': Operation not permitted\n');
          code = 1; return;
        }
      }
      if (newUid != null) n.uid = newUid;
      if (newGid != null) n.gid = newGid;
      n.mtime = Date.now();
      if (p.opts.v) {
        io.write('ownership of ' + e.display + ' retained/changed to ' +
                 entUserName(n.uid) + ':' + entGroupName(n.gid) + '\n');
      }
    });
  });
  if (typeof scheduleRootSave === 'function') scheduleRootSave();
  return code;
});
entReg('stat', function (args, sess, io) {
  var usage = 'Usage: stat [OPTION]... FILE...\n' +
    '  -L, --dereference  follow symlinks (default: show the link)\n' +
    '  -c FORMAT, --format=FORMAT  %n %s %a %A %U %u %G %g %F %f %h %i\n' +
    '                              %y %Y %x %X %z %Z %%\n' +
    '  -t, --terse  -f, --file-system';
  var p = entArgs('stat', args, io, usage, {
    bool: 'Ltf', val: 'c',
    long: { dereference: 'L', terse: 't', 'file-system': 'f', format: 'c' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) { io.writeErr('stat: missing operand\n'); return 1; }
  var fmt = p.opts.c ? entOptVal(p.opts, 'c') : null;
  var code = 0;
  p.pos.forEach(function (f) {
    var st = p.opts.L ? entStat(f, sess.cwd) : entLstat(f, sess.cwd);
    if (!st) {
      io.writeErr('stat: ' + f + ': No such file or directory\n');
      code = 1; return;
    }
    if (p.opts.f) {
      var totalMiB = 768, used = 0;
      try {
        totalMiB = ensurePartState().vfsSizeMiB;
        used = usedBytes();
      } catch (e) { /* fall back */ }
      io.write('  File: "' + f + '"\n    ID: 0        Namelen: 255     ' +
               'Type: idbfs\nBlock size: 4096       Fundamental block size: 4096\n' +
               'Blocks: Total: ' + Math.floor(totalMiB * 1048576 / 4096) +
               '   Free: ' + Math.floor((totalMiB * 1048576 - used) / 4096) +
               '   Available: ' +
               Math.floor((totalMiB * 1048576 - used) / 4096) + '\n' +
               'Inodes: Total: 0          Free: 0\n');
      return;
    }
    var typeName = st.type === 'dir' ? 'directory'
      : st.type === 'link' ? 'symbolic link'
      : st.rawType === 'dev' ? 'character special file'
      : st.size === 0 ? 'regular empty file' : 'regular file';
    var inode = 0;
    for (var i = 0; i < st.path.length; i++) {
      inode = (inode * 31 + st.path.charCodeAt(i)) >>> 0;
    }
    function field(ch) {
      switch (ch) {
        case 'n': return f;
        case 'N': return st.type === 'link' ? "'" + f + "' -> '" + st.target + "'"
                                            : "'" + f + "'";
        case 's': return String(st.size);
        case 'a': return (st.mode & 0o7777).toString(8);
        case 'A': return entModeString(st);
        case 'U': return entUserName(st.uid);
        case 'u': return String(st.uid);
        case 'G': return entGroupName(st.gid);
        case 'g': return String(st.gid);
        case 'F': return typeName;
        case 'f': return (st.mode & 0o7777).toString(16);
        case 'h': return '1';
        case 'i': return String(inode);
        case 'b': return String(Math.ceil(st.size / 512));
        case 'B': return '512';
        case 'o': return '4096';
        case 'y': case 'x': case 'z':
          return new Date(st.mtime || 0).toISOString().replace('T', ' ')
            .replace(/\.\d+Z$/, ' +0000');
        case 'Y': case 'X': case 'Z':
          return String(Math.floor((st.mtime || 0) / 1000));
        case '%': return '%';
        default: return '%' + ch;
      }
    }
    if (fmt != null) {
      io.write(fmt.replace(/\\n/g, '\n').replace(/\\t/g, '\t')
                  .replace(/%(.)/g, function (_m, ch) { return field(ch); }) + '\n');
    } else if (p.opts.t) {
      io.write([f, st.size, Math.ceil(st.size / 512), (st.mode & 0o7777).toString(16),
                st.uid, st.gid, '0', inode, 1, 0, 0,
                Math.floor((st.mtime || 0) / 1000),
                Math.floor((st.mtime || 0) / 1000),
                Math.floor((st.mtime || 0) / 1000), 4096].join(' ') + '\n');
    } else {
      io.write('  File: ' + f +
        (st.type === 'link' ? ' -> ' + st.target : '') + '\n' +
        '  Size: ' + st.size + '\tBlocks: ' + Math.ceil(st.size / 512) +
        '\tIO Block: 4096   ' + typeName + '\n' +
        'Device: 0,1\tInode: ' + inode + '\tLinks: 1\n' +
        'Access: (' + (st.mode & 0o7777).toString(8).padStart(4, '0') + '/' +
        entModeString(st) + ')  Uid: (' + st.uid + '/' + entUserName(st.uid) +
        ')   Gid: (' + st.gid + '/' + entGroupName(st.gid) + ')\n' +
        'Access: ' + field('y') + '\nModify: ' + field('y') +
        '\nChange: ' + field('y') + '\n');
    }
  });
  return code;
}, true);
function entFileType(bytes, st) {
  if (st) {
    if (st.type === 'dir') return { desc: 'directory', mime: 'inode/directory' };
    if (st.type === 'link') {
      return { desc: 'symbolic link to ' + st.target, mime: 'inode/symlink' };
    }
    if (st.rawType === 'dev') {
      return { desc: 'character special file', mime: 'inode/chardevice' };
    }
  }
  if (!bytes || bytes.length === 0) return { desc: 'empty', mime: 'inode/x-empty' };
  function has(sig, off) {
    off = off || 0;
    for (var i = 0; i < sig.length; i++) if (bytes[off + i] !== sig[i]) return false;
    return true;
  }
  function ascii(off, len) { return dec(bytes.slice(off, off + len)); }
  if (has([0x7f, 0x45, 0x4c, 0x46])) {
    var cls = bytes[4] === 2 ? '64-bit' : '32-bit';
    var endian = bytes[5] === 2 ? 'MSB' : 'LSB';
    var machine = bytes[18] | (bytes[19] << 8);
    var arch = { 62: 'x86-64', 183: 'ARM aarch64', 40: 'ARM', 3: 'Intel 80386',
                 243: 'RISC-V' }[machine] || ('machine ' + machine);
    var kind = { 1: 'relocatable', 2: 'executable', 3: 'shared object',
                 4: 'core file' }[bytes[16]] || 'object';
    return { desc: 'ELF ' + cls + ' ' + endian + ' ' + kind + ', ' + arch,
             mime: 'application/x-executable' };
  }
  if (has([0x1f, 0x8b])) return { desc: 'gzip compressed data', mime: 'application/gzip' };
  if (has([0x50, 0x4b, 0x03, 0x04]) || has([0x50, 0x4b, 0x05, 0x06]) ||
      has([0x50, 0x4b, 0x07, 0x08])) {
    return { desc: 'Zip archive data', mime: 'application/zip' };
  }
  if (bytes.length > 265 && ascii(257, 5) === 'ustar') {
    return { desc: 'POSIX tar archive', mime: 'application/x-tar' };
  }
  if (has([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    var w = bytes.length >= 24
      ? (bytes[16] << 24 | bytes[17] << 16 | bytes[18] << 8 | bytes[19]) : 0;
    var h = bytes.length >= 24
      ? (bytes[20] << 24 | bytes[21] << 16 | bytes[22] << 8 | bytes[23]) : 0;
    return { desc: 'PNG image data' + (w ? ', ' + w + ' x ' + h : ''),
             mime: 'image/png' };
  }
  if (has([0xff, 0xd8, 0xff])) return { desc: 'JPEG image data', mime: 'image/jpeg' };
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') {
    return { desc: 'GIF image data', mime: 'image/gif' };
  }
  if (ascii(0, 4) === '%PDF') {
    return { desc: 'PDF document, version ' + ascii(5, 3), mime: 'application/pdf' };
  }
  if (has([0x42, 0x5a, 0x68])) return { desc: 'bzip2 compressed data', mime: 'application/x-bzip2' };
  if (has([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) {
    return { desc: 'XZ compressed data', mime: 'application/x-xz' };
  }
  if (has([0x28, 0xb5, 0x2f, 0xfd])) {
    return { desc: 'Zstandard compressed data', mime: 'application/zstd' };
  }
  if (has([0x00, 0x61, 0x73, 0x6d])) {
    return { desc: 'WebAssembly (wasm) binary module', mime: 'application/wasm' };
  }
  if (ascii(0, 8) === '!<arch>\n') {
    return { desc: 'current ar archive', mime: 'application/x-archive' };
  }
  var text = dec(bytes.slice(0, 4096));
  if (text.indexOf('#!') === 0) {
    var first = text.split('\n')[0].slice(2).trim();
    return { desc: first + ' script, ASCII text executable',
             mime: 'text/x-shellscript' };
  }
  var sample = bytes.slice(0, 4096), binary = false;
  for (var i = 0; i < sample.length; i++) {
    var b = sample[i];
    if (b === 0 || (b < 7) || (b > 13 && b < 32 && b !== 27)) { binary = true; break; }
  }
  if (binary) return { desc: 'data', mime: 'application/octet-stream' };
  var trimmed = text.trim();
  if (/^<\?xml/.test(trimmed)) return { desc: 'XML document, ASCII text', mime: 'text/xml' };
  if (/^<!doctype html|^<html/i.test(trimmed)) {
    return { desc: 'HTML document, ASCII text', mime: 'text/html' };
  }
  if ((trimmed.charAt(0) === '{' || trimmed.charAt(0) === '[')) {
    try {
      JSON.parse(dec(bytes));
      return { desc: 'JSON data', mime: 'application/json' };
    } catch (e) { /* not json */ }
  }
  var utf8 = true;
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch (e) { utf8 = false; }
  var nonAscii = sample.some(function (b) { return b > 127; });
  return { desc: (nonAscii && utf8 ? 'Unicode text, UTF-8 text' : 'ASCII text') +
                 (bytes[bytes.length - 1] === 10 ? '' : ', with no line terminators'),
           mime: 'text/plain' };
}
entReg('file', function (args, sess, io) {
  var usage = 'Usage: file [OPTION]... FILE...\n' +
    'Determine file type by magic bytes and content.\n' +
    '  -b, --brief  omit filenames  -i, --mime-type  -L, --dereference';
  var p = entArgs('file', args, io, usage, {
    bool: 'biL',
    long: { brief: 'b', 'mime-type': 'i', dereference: 'L' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) { io.writeErr('file: missing operand\n'); return 1; }
  var code = 0;
  p.pos.forEach(function (f) {
    var info;
    if (f === '-') {
      info = entFileType(enc(io.stdin || ''), null);
    } else {
      var st = p.opts.L ? entStat(f, sess.cwd) : entLstat(f, sess.cwd);
      if (!st) {
        io.writeErr('file: ' + f + ': No such file or directory\n');
        code = 1; return;
      }
      var bytes = st.type === 'file' ? entRead(f, sess.cwd) : null;
      info = entFileType(bytes, st);
      if (p.opts.L && st.type !== 'link') info = entFileType(bytes, st);
    }
    var value = p.opts.i ? info.mime : info.desc;
    io.write(p.opts.b ? value + '\n' : f + ': ' + value + '\n');
  });
  return code;
});
entReg('du', function (args, sess, io) {
  var usage = 'Usage: du [OPTION]... [FILE]...\n' +
    'Summarize disk usage (apparent size in this VFS).\n' +
    '  -h, --human-readable  -s, --summarize  -a, --all\n' +
    '  -c, --total  -b, --bytes  -k  1K blocks  -m  1M blocks\n' +
    '  -d N, --max-depth=N  -L, --dereference  -x, --one-file-system';
  var p = entArgs('du', args, io, usage, {
    bool: 'hsacbkmLx', val: 'd',
    long: { 'human-readable': 'h', summarize: 's', all: 'a', total: 'c',
            bytes: 'b', dereference: 'L', 'one-file-system': 'x',
            'max-depth': 'd', 'apparent-size': '!apparent' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var maxDepth = p.opts.d ? Number(entOptVal(p.opts, 'd')) : null;
  if (p.opts.s) maxDepth = 0;
  var targets = p.pos.length ? p.pos : ['.'];
  var code = 0, grand = 0;
  function fmt(bytes) {
    if (p.opts.h) return entHuman(bytes);
    if (p.opts.b || p.opts.apparent) return String(bytes);
    if (p.opts.m) return String(Math.ceil(bytes / 1048576));
    return String(Math.ceil(bytes / 1024));
  }
  targets.forEach(function (t) {
    var lst = entLstat(t, sess.cwd);
    if (!lst) {
      io.writeErr('du: ' + t + ': No such file or directory\n');
      code = 1; return;
    }
    var entries = entWalk(t, sess, { followLinks: !!p.opts.L,
                                     skipVirtual: !!p.opts.x });
    var sizes = {};
    entries.slice().reverse().forEach(function (e) {
      var own = e.stat && e.stat.type !== 'dir' ? e.stat.size
        : e.lstat.type === 'link' && !p.opts.L ? e.lstat.size : 0;
      var total = own + (sizes[e.path] || 0);
      sizes[e.path] = total;
      var parent = parentPath(e.path);
      if (e.depth > 0) sizes[parent] = (sizes[parent] || 0) + total;
      e.total = total;
    });
    entries.slice().reverse().forEach(function (e) {
      var isDir = e.stat && e.stat.type === 'dir';
      if (maxDepth != null && e.depth > maxDepth) return;
      if (!isDir && !p.opts.a && e.depth !== 0) return;
      if (p.opts.s && e.depth !== 0) return;
      io.write(fmt(e.total) + '\t' + e.display + '\n');
    });
    grand += entries.length ? entries[0].total : 0;
  });
  if (p.opts.c) io.write(fmt(grand) + '\ttotal\n');
  return code;
});
entReg('df', function (args, sess, io) {
  var usage = 'Usage: df [OPTION]... [FILE]...\n' +
    'Report file system disk space usage.\n' +
    '  -h, --human-readable  -H, --si  -k  1K blocks  -m  1M blocks\n' +
    '  -T, --print-type  -i, --inodes  --total';
  var p = entArgs('df', args, io, usage, {
    bool: 'hHkmTi',
    long: { 'human-readable': 'h', si: 'H', 'print-type': 'T',
            inodes: 'i', total: '!total' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var st = null, used = 0;
  try { st = ensurePartState(); used = usedBytes(); } catch (e) { /* fallback */ }
  var rows = [];
  var rootMiB = st ? st.vfsSizeMiB : 768;
  rows.push({ fs: '/dev/vda1', type: 'idbfs', size: rootMiB * 1048576,
              used: used, mount: '/' });
  if (st) {
    st.partitions.forEach(function (part) {
      if (part.mountpoint && part.mountpoint !== '/') {
        var u = Object.keys(part.files || {}).reduce(function (acc, k) {
          return acc + String(part.files[k]).length;
        }, 0);
        rows.push({ fs: '/dev/' + part.name, type: part.fstype,
                    size: part.sizeMiB * 1048576, used: u,
                    mount: part.mountpoint });
      }
    });
  }
  var ram = typeof RAM_BYTES !== 'undefined' ? RAM_BYTES : 97 * 1048576;
  rows.push({ fs: 'tmpfs', type: 'tmpfs', size: Math.floor(ram / 2),
              used: 0, mount: '/tmp' });
  rows.push({ fs: 'proc', type: 'proc', size: 0, used: 0, mount: '/proc' });
  rows.push({ fs: 'devtmpfs', type: 'devtmpfs', size: Math.floor(ram / 2),
              used: 0, mount: '/dev' });
  var code = 0;
  if (p.pos.length) {
    var picked = [];
    p.pos.forEach(function (f) {
      var abs = normPath(f, sess.cwd);
      if (!entLstat(abs)) {
        io.writeErr('df: ' + f + ': No such file or directory\n');
        code = 1; return;
      }
      var best = rows[0];
      rows.forEach(function (r) {
        if ((abs === r.mount || abs.indexOf(r.mount + '/') === 0) &&
            r.mount.length >= best.mount.length) best = r;
      });
      if (picked.indexOf(best) < 0) picked.push(best);
    });
    rows = picked;
  }
  if (p.opts.total && rows.length > 1) {
    rows.push({ fs: 'total', type: '-',
                size: rows.reduce(function (a, r) { return a + r.size; }, 0),
                used: rows.reduce(function (a, r) { return a + r.used; }, 0),
                mount: '-' });
  }
  function num(bytes) {
    if (p.opts.h) return entHuman(bytes);
    if (p.opts.H) return entHuman(bytes, true);
    if (p.opts.m) return String(Math.ceil(bytes / 1048576));
    return String(Math.ceil(bytes / 1024));
  }
  var unit = p.opts.m ? '1M-blocks' : '1K-blocks';
  io.write('Filesystem' + (p.opts.T ? '     Type' : '') +
    (p.opts.i ? '      Inodes  IUsed   IFree IUse% Mounted on'
              : entPad(p.opts.h || p.opts.H ? 'Size' : unit, 14) +
                entPad('Used', 10) + entPad('Avail', 11) +
                ' Use% Mounted on') + '\n');
  rows.forEach(function (r) {
    var avail = Math.max(0, r.size - r.used);
    var pct = r.size ? Math.ceil(r.used / r.size * 100) : 0;
    if (p.opts.i) {
      io.write(entPad(r.fs, 16, true) + (p.opts.T ? entPad(r.type, 8, true) : '') +
               entPad('-', 10) + entPad('-', 8) + entPad('-', 8) +
               '    - ' + r.mount + '\n');
      return;
    }
    io.write(entPad(r.fs, 16, true) +
      (p.opts.T ? entPad(r.type, 8, true) : '') +
      entPad(num(r.size), 10) + entPad(num(r.used), 10) +
      entPad(num(avail), 11) + entPad(pct + '%', 5) + ' ' + r.mount + '\n');
  });
  return code;
});
entReg('ls', function (args, sess, io) {
  var usage = 'Usage: ls [OPTION]... [FILE]...\n' +
    '  -l  long format  -a, --all  -A  almost all  -h, --human-readable\n' +
    '  -1  one per line  -R, --recursive  -r, --reverse\n' +
    '  -t  sort by time  -S  sort by size  -d, --directory  -i, --inode\n' +
    '  -F, --classify  append indicator (/ * @)';
  var p = entArgs('ls', args, io, usage, {
    bool: 'laAh1RrtSdiF',
    long: { all: 'a', 'human-readable': 'h', recursive: 'R', reverse: 'r',
            directory: 'd', inode: 'i', classify: 'F' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var targets = p.pos.length ? p.pos : ['.'];
  var code = 0;
  function inodeOf(path) {
    var h = 0;
    for (var i = 0; i < path.length; i++) h = (h * 31 + path.charCodeAt(i)) >>> 0;
    return h;
  }
  function lineFor(display, lst, st) {
    var name = display;
    if (p.opts.F) {
      if (lst.type === 'link') name += '@';
      else if (st && st.type === 'dir') name += '/';
      else if (lst.mode & 0o111) name += '*';
    }
    var prefix = p.opts.i ? inodeOf(lst.path) + ' ' : '';
    if (!p.opts.l) return prefix + name + '\n';
    var size = p.opts.h ? entHuman(lst.size) : String(lst.size);
    var suffix = lst.type === 'link' ? ' -> ' + lst.target
      : st && st.type === 'dir' ? '/' : '';
    return prefix + entModeString(lst) + ' 1 ' +
      entPad(entUserName(lst.uid), 8, true) + ' ' +
      entPad(entGroupName(lst.gid), 8, true) + ' ' +
      entPad(size, 8) + ' ' + entDateShort(lst.mtime) + ' ' +
      name + suffix + '\n';
  }
  function listDir(display, abs, header) {
    var names = entListNames(abs) || [];
    if (!p.opts.a && !p.opts.A) {
      names = names.filter(function (n) { return n.charAt(0) !== '.'; });
    }
    var items = names.map(function (name) {
      var childAbs = (abs === '/' ? '' : abs) + '/' + name;
      return { name: name, abs: childAbs, lst: entLstat(childAbs),
               st: entStat(childAbs) };
    }).filter(function (x) { return x.lst; });
    if (p.opts.t) items.sort(function (a, b) { return b.lst.mtime - a.lst.mtime; });
    else if (p.opts.S) items.sort(function (a, b) { return b.lst.size - a.lst.size; });
    if (p.opts.r) items.reverse();
    if (header) io.write(display + ':\n');
    if (p.opts.a && !p.opts.R) {
      io.write(lineFor('.', entLstat(abs), entStat(abs)));
      io.write(lineFor('..', entLstat(parentPath(abs)), null));
    }
    if (p.opts.l || p.opts['1'] || !io.tty) {
      items.forEach(function (x) { io.write(lineFor(x.name, x.lst, x.st)); });
    } else {
      io.write(items.map(function (x) {
        return x.name + (x.lst.type === 'link' ? '@'
          : x.st && x.st.type === 'dir' ? '/' : '');
      }).join('  ') + (items.length ? '\n' : ''));
    }
    if (p.opts.R) {
      items.forEach(function (x) {
        if (x.st && x.st.type === 'dir' && x.lst.type !== 'link' &&
            !entIsVirtual(x.abs)) {
          io.write('\n');
          listDir(entJoinDisplay(display, x.name), x.abs, true);
        }
      });
    }
  }
  targets.forEach(function (t, idx) {
    var abs = normPath(t, sess.cwd);
    var lst = entLstat(abs);
    if (!lst) {
      io.writeErr('ls: ' + t + ': No such file or directory\n');
      code = 1; return;
    }
    var st = entStat(abs);
    if (p.opts.d || !st || st.type !== 'dir') {
      io.write(lineFor(t, lst, st));
      return;
    }
    if (targets.length > 1 || p.opts.R) {
      if (idx > 0) io.write('\n');
      listDir(t, abs, targets.length > 1 || p.opts.R);
    } else listDir(t, abs, false);
  });
  return code;
});
entReg('cat', function (args, sess, io) {
  var usage = 'Usage: cat [OPTION]... [FILE]...\n' +
    'Concatenate FILEs to standard output. With no FILE, or -, read stdin.\n' +
    '  -n, --number  number all output lines\n' +
    '  -b, --number-nonblank  -s, --squeeze-blank  -E, --show-ends\n' +
    '  -T, --show-tabs  -A, --show-all  -v, --show-nonprinting';
  var p = entArgs('cat', args, io, usage, {
    bool: 'nbsETAv',
    long: { number: 'n', 'number-nonblank': 'b', 'squeeze-blank': 's',
            'show-ends': 'E', 'show-tabs': 'T', 'show-all': 'A',
            'show-nonprinting': 'v' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var showEnds = !!(p.opts.E || p.opts.A);
  var showTabs = !!(p.opts.T || p.opts.A);
  var showNon = !!(p.opts.v || p.opts.A);
  var lineNo = 0, prevBlank = false, code = 0;
  function emit(text) {
    if (!p.opts.n && !p.opts.b && !p.opts.s && !showEnds && !showTabs && !showNon) {
      io.write(text);
      return;
    }
    var endsNl = text.endsWith('\n');
    linesOf(text).forEach(function (line) {
      var blank = line === '';
      if (p.opts.s && blank && prevBlank) return;
      prevBlank = blank;
      var out = line;
      if (showTabs) out = out.replace(/\t/g, '^I');
      if (showNon) {
        out = out.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, function (ch) {
          return ch === '\x7f' ? '^?' : '^' + String.fromCharCode(ch.charCodeAt(0) + 64);
        });
      }
      var prefix = '';
      if (p.opts.b) {
        if (!blank) prefix = String(++lineNo).padStart(6) + '\t';
      } else if (p.opts.n) prefix = String(++lineNo).padStart(6) + '\t';
      io.write(prefix + out + (showEnds ? '$' : '') + '\n');
    });
    if (!endsNl && text && !p.opts.n && !p.opts.b) {
      /* linesOf dropped nothing; trailing partial line already printed */
    }
  }
  var files = p.pos.length ? p.pos : ['-'];
  files.forEach(function (f) {
    if (f === '-') { emit(io.stdin || ''); return; }
    var st = entStat(f, sess.cwd);
    if (!st) {
      io.writeErr('cat: ' + f + ': No such file or directory\n');
      code = 1; return;
    }
    if (st.type === 'dir') {
      io.writeErr('cat: ' + f + ': Is a directory\n');
      code = 1; return;
    }
    if (!entCan(sess, st, 4)) { entDeny('cat', f, io); code = 1; return; }
    var data = entRead(f, sess.cwd);
    if (data == null) {
      io.writeErr('cat: ' + f + ': No such file or directory\n');
      code = 1; return;
    }
    emit(dec(data));
  });
  return code;
});

/* ---------------- text commands ---------------- */
async function entHeadTail(prog, args, sess, io, isHead) {
  var usage = 'Usage: ' + prog + ' [OPTION]... [FILE]...\n' +
    (isHead ? 'Print the first 10 lines of each FILE.\n'
            : 'Print the last 10 lines of each FILE.\n') +
    '  -n NUM  lines (tail: -n +NUM starts at line NUM; head: -n -NUM\n' +
    '          prints all but the last NUM)  -c NUM  bytes\n' +
    '  -q, --quiet  never print headers  -v, --verbose  always print' +
    (isHead ? '' : '\n  -f, --follow  follow appended data (tty only)');
  var p = entArgs(prog, args, io, usage, {
    bool: isHead ? 'qv' : 'qvf', val: 'nc', negNum: true,
    long: { quiet: 'q', verbose: 'v', follow: 'f', lines: 'n', bytes: 'c' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var files = [], count = 10, bytesMode = false, fromStart = false, neg = false;
  p.pos.forEach(function (a) {
    if (/^-\d+$/.test(a) && !files.length && !p.opts.n && !p.opts.c) {
      count = Number(a.slice(1));
    } else if (/^\+\d+$/.test(a) && !isHead && !files.length) {
      count = Number(a.slice(1)); fromStart = true;
    } else files.push(a);
  });
  var spec = p.opts.c ? entOptVal(p.opts, 'c') : p.opts.n ? entOptVal(p.opts, 'n') : null;
  if (spec != null) {
    bytesMode = !!p.opts.c;
    var m = String(spec).match(/^([+-]?)(\d+)([kKmMgG]?)$/);
    if (!m) { io.writeErr(prog + ': invalid number: ' + spec + '\n'); return 1; }
    count = Number(m[2]) * ({ '': 1, k: 1024, K: 1024, m: 1048576, M: 1048576,
                              g: 1073741824, G: 1073741824 }[m[3]]);
    if (!isHead && m[1] === '+') fromStart = true;
    if (isHead && m[1] === '-') neg = true;
    if (!isHead && m[1] === '-') { /* -n -5 means last 5 */ }
  }
  var input = entReadInputs(prog, files, sess, io);
  var showHeader = p.opts.v || (!p.opts.q && input.items.length > 1);
  input.items.forEach(function (f, idx) {
    if (showHeader) io.write((idx ? '\n' : '') + '==> ' + f.name + ' <==\n');
    if (bytesMode) {
      var b = f.bytes, slice;
      if (isHead) slice = neg ? b.slice(0, Math.max(0, b.length - count))
                              : b.slice(0, count);
      else slice = fromStart ? b.slice(Math.max(0, count - 1))
                             : b.slice(Math.max(0, b.length - count));
      io.write(dec(slice));
      return;
    }
    var ls = linesOf(f.text), out;
    if (isHead) out = neg ? ls.slice(0, Math.max(0, ls.length - count))
                          : ls.slice(0, count);
    else out = fromStart ? ls.slice(Math.max(0, count - 1))
                         : count === 0 ? [] : ls.slice(-count);
    out.forEach(function (l) { io.write(l + '\n'); });
  });
  if (!isHead && p.opts.f && io.tty && files.length === 1 && files[0] !== '-') {
    var lastSize = input.items.length ? input.items[0].bytes.length : 0;
    var stop = false;
    while (!stop) {
      var key = await entReadKey(io, 500);
      if (key === '\x03' || key === 'q') break;
      var data = entRead(files[0], sess.cwd);
      if (data && data.length > lastSize) {
        io.write(dec(data.slice(lastSize)));
        lastSize = data.length;
      } else if (data && data.length < lastSize) {
        io.writeErr('tail: ' + files[0] + ': file truncated\n');
        lastSize = data.length;
      }
    }
  }
  return input.code;
}
entReg('head', function (a, s, io) { return entHeadTail('head', a, s, io, true); }, true);
entReg('tail', function (a, s, io) { return entHeadTail('tail', a, s, io, false); }, true);
entReg('wc', function (args, sess, io) {
  var usage = 'Usage: wc [OPTION]... [FILE]...\n' +
    'Print newline, word and byte counts.\n' +
    '  -l, --lines  -w, --words  -c, --bytes  -m, --chars\n' +
    '  -L, --max-line-length';
  var p = entArgs('wc', args, io, usage, {
    bool: 'lwc mL'.replace(' ', ''),
    long: { lines: 'l', words: 'w', bytes: 'c', chars: 'm',
            'max-line-length': 'L' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var any = p.opts.l || p.opts.w || p.opts.c || p.opts.m || p.opts.L;
  var input = entReadInputs('wc', p.pos, sess, io);
  var totals = { l: 0, w: 0, c: 0, m: 0, L: 0 };
  function counts(f) {
    var ls = f.text.split('\n');
    return { l: (f.text.match(/\n/g) || []).length,
             w: f.text.trim() ? f.text.trim().split(/\s+/).length : 0,
             c: f.bytes.length, m: Array.from(f.text).length,
             L: ls.reduce(function (a, l) { return Math.max(a, l.length); }, 0) };
  }
  function show(c, name) {
    var parts = [];
    if (!any || p.opts.l) parts.push(c.l);
    if (!any || p.opts.w) parts.push(c.w);
    if (p.opts.m) parts.push(c.m);
    if (!any || p.opts.c) parts.push(c.c);
    if (p.opts.L) parts.push(c.L);
    io.write(parts.map(function (n) { return entPad(n, 7); }).join(' ') +
             (name && name !== '-' ? ' ' + name : '') + '\n');
  }
  input.items.forEach(function (f) {
    var c = counts(f);
    ['l', 'w', 'c', 'm'].forEach(function (k) { totals[k] += c[k]; });
    totals.L = Math.max(totals.L, c.L);
    show(c, f.name);
  });
  if (input.items.length > 1) show(totals, 'total');
  return input.code;
}, true);
function entSortKey(line, keyDef, sep) {
  var fields = sep != null ? line.split(sep)
    : line.trim() === '' ? [] : line.trim().split(/\s+/);
  var start = keyDef.startField - 1;
  var end = keyDef.endField == null ? fields.length : keyDef.endField;
  var slice = fields.slice(start, end);
  var text = slice.join(sep == null ? ' ' : sep);
  if (keyDef.startChar) text = text.slice(keyDef.startChar - 1);
  if (keyDef.endChar && keyDef.endField != null) {
    /* approximate: trim to endChar within last field */
    var last = slice[slice.length - 1] || '';
    text = slice.slice(0, -1).concat([last.slice(0, keyDef.endChar)])
      .join(sep == null ? ' ' : sep);
  }
  return text;
}
entReg('sort', function (args, sess, io) {
  var usage = 'Usage: sort [OPTION]... [FILE]...\n' +
    'Write sorted concatenation of FILEs to standard output.\n' +
    '  -n, --numeric-sort  -g, --general-numeric-sort  -h, --human-numeric-sort\n' +
    '  -M, --month-sort  -V, --version-sort  -r, --reverse  -u, --unique\n' +
    '  -f, --ignore-case  -b, --ignore-leading-blanks  -d, --dictionary-order\n' +
    '  -k KEYDEF  sort by key (e.g. -k2,2n)  -t SEP  field separator\n' +
    '  -s, --stable  -c, --check  -o FILE  output to FILE  -z  NUL lines';
  var p = entArgs('sort', args, io, usage, {
    bool: 'nghMVrufbdscz', val: 'kto',
    long: { 'numeric-sort': 'n', 'general-numeric-sort': 'g',
            'human-numeric-sort': 'h', 'month-sort': 'M',
            'version-sort': 'V', reverse: 'r', unique: 'u',
            'ignore-case': 'f', 'ignore-leading-blanks': 'b',
            'dictionary-order': 'd', stable: 's', check: 'c' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var sep = p.opts.t ? entOptVal(p.opts, 't') : null;
  var keyDefs = (p.opts.k || []).map(function (spec) {
    var m = String(spec).match(/^(\d+)(?:\.(\d+))?([a-z]*)(?:,(\d+)(?:\.(\d+))?([a-z]*))?$/);
    if (!m) return null;
    return { startField: Number(m[1]), startChar: m[2] ? Number(m[2]) : 0,
             flags: (m[3] || '') + (m[6] || ''),
             endField: m[4] ? Number(m[4]) : null,
             endChar: m[5] ? Number(m[5]) : 0 };
  });
  if (keyDefs.indexOf(null) >= 0) {
    io.writeErr('sort: invalid key definition\n');
    return 2;
  }
  var input = entReadInputs('sort', p.pos, sess, io);
  if (input.code && !input.items.length) return input.code;
  var lines = [];
  input.items.forEach(function (f) {
    var parts = p.opts.z ? f.text.split('\0') : linesOf(f.text);
    if (p.opts.z && parts.length && parts[parts.length - 1] === '') parts.pop();
    lines.push.apply(lines, parts);
  });
  var months = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7,
                 AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
  function humanNum(s) {
    var m = String(s).trim().match(/^([+-]?[0-9]*\.?[0-9]+)\s*([KMGTPE]?)/i);
    if (!m) return 0;
    var mult = { '': 1, K: 1024, M: 1048576, G: 1073741824,
                 T: 1099511627776, P: 1125899906842624,
                 E: 1152921504606846976 }[m[2].toUpperCase()];
    return parseFloat(m[1]) * mult;
  }
  function versionCmp(a, b) {
    var pa = String(a).split(/(\d+)/), pb = String(b).split(/(\d+)/);
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      var x = pa[i] || '', y = pb[i] || '';
      if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
        if (Number(x) !== Number(y)) return Number(x) - Number(y);
      } else if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }
  function compareText(a, b, flags) {
    var numeric = flags.indexOf('n') >= 0 || p.opts.n;
    var general = flags.indexOf('g') >= 0 || p.opts.g;
    var human = flags.indexOf('h') >= 0 || p.opts.h;
    var month = flags.indexOf('M') >= 0 || p.opts.M;
    var version = flags.indexOf('V') >= 0 || p.opts.V;
    var fold = flags.indexOf('f') >= 0 || p.opts.f;
    var blank = flags.indexOf('b') >= 0 || p.opts.b;
    var x = a, y = b;
    if (blank) { x = x.replace(/^\s+/, ''); y = y.replace(/^\s+/, ''); }
    if (p.opts.d) {
      x = x.replace(/[^A-Za-z0-9 \t]/g, '');
      y = y.replace(/[^A-Za-z0-9 \t]/g, '');
    }
    var cmp;
    if (numeric || general) cmp = (parseFloat(x) || 0) - (parseFloat(y) || 0);
    else if (human) cmp = humanNum(x) - humanNum(y);
    else if (month) {
      cmp = (months[x.trim().slice(0, 3).toUpperCase()] || 0) -
            (months[y.trim().slice(0, 3).toUpperCase()] || 0);
    } else if (version) cmp = versionCmp(x, y);
    else {
      if (fold) { x = x.toLowerCase(); y = y.toLowerCase(); }
      cmp = x < y ? -1 : x > y ? 1 : 0;
    }
    if (flags.indexOf('r') >= 0) cmp = -cmp;
    return cmp;
  }
  function compare(a, b) {
    if (keyDefs.length) {
      for (var i = 0; i < keyDefs.length; i++) {
        var c = compareText(entSortKey(a, keyDefs[i], sep),
                            entSortKey(b, keyDefs[i], sep), keyDefs[i].flags);
        if (c) return p.opts.r ? -c : c;
      }
      if (p.opts.s) return 0;
      var last = compareText(a, b, '');
      return p.opts.r ? -last : last;
    }
    var c2 = compareText(a, b, '');
    return p.opts.r ? -c2 : c2;
  }
  if (p.opts.c) {
    for (var i = 1; i < lines.length; i++) {
      if (compare(lines[i - 1], lines[i]) > 0) {
        io.writeErr('sort: ' + (p.pos[0] || '-') + ':' + (i + 1) +
                    ': disorder: ' + lines[i] + '\n');
        return 1;
      }
    }
    return input.code;
  }
  var decorated = lines.map(function (l, idx) { return { l: l, idx: idx }; });
  decorated.sort(function (a, b) {
    return compare(a.l, b.l) || (p.opts.s ? a.idx - b.idx : 0);
  });
  var sorted = decorated.map(function (d) { return d.l; });
  if (p.opts.u) {
    sorted = sorted.filter(function (l, idx) {
      return idx === 0 || compare(sorted[idx - 1], l) !== 0;
    });
  }
  var outText = sorted.join(p.opts.z ? '\0' : '\n') +
    (sorted.length ? (p.opts.z ? '\0' : '\n') : '');
  if (p.opts.o) {
    if (!entWriteFile('sort', entOptVal(p.opts, 'o'), outText, sess, io)) return 1;
  } else io.write(outText);
  return input.code;
}, true);
entReg('uniq', function (args, sess, io) {
  var usage = 'Usage: uniq [OPTION]... [INPUT [OUTPUT]]\n' +
    'Filter adjacent matching lines.\n' +
    '  -c, --count  -d, --repeated  -u, --unique  -i, --ignore-case\n' +
    '  -f N, --skip-fields=N  -s N, --skip-chars=N  -w N, --check-chars=N';
  var p = entArgs('uniq', args, io, usage, {
    bool: 'cdui', val: 'fsw',
    long: { count: 'c', repeated: 'd', unique: 'u', 'ignore-case': 'i',
            'skip-fields': 'f', 'skip-chars': 's', 'check-chars': 'w' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (p.pos.length > 2) { io.writeErr('uniq: extra operand\n'); return 1; }
  var input = entReadInputs('uniq', p.pos.slice(0, 1), sess, io);
  if (input.code) return input.code;
  var skipF = Number(entOptVal(p.opts, 'f', 0)) || 0;
  var skipC = Number(entOptVal(p.opts, 's', 0)) || 0;
  var checkC = p.opts.w ? Number(entOptVal(p.opts, 'w')) : null;
  function key(line) {
    var s = line;
    for (var i = 0; i < skipF; i++) s = s.replace(/^\s*\S+/, '');
    s = s.slice(skipC);
    if (checkC != null) s = s.slice(0, checkC);
    return p.opts.i ? s.toLowerCase() : s;
  }
  var lines = linesOf(input.items[0].text), out = [];
  for (var i = 0; i < lines.length;) {
    var j = i + 1;
    while (j < lines.length && key(lines[j]) === key(lines[i])) j++;
    var n = j - i;
    if ((!p.opts.d || n > 1) && (!p.opts.u || n === 1)) {
      out.push((p.opts.c ? entPad(n, 7) + ' ' : '') + lines[i]);
    }
    i = j;
  }
  var text = out.length ? out.join('\n') + '\n' : '';
  if (p.pos[1]) {
    if (!entWriteFile('uniq', p.pos[1], text, sess, io)) return 1;
  } else io.write(text);
  return 0;
}, true);
entReg('cut', function (args, sess, io) {
  var usage = 'Usage: cut OPTION... [FILE]...\n' +
    'Print selected parts of lines.\n' +
    '  -b LIST, --bytes=LIST  -c LIST, --characters=LIST\n' +
    '  -f LIST, --fields=LIST  -d DELIM, --delimiter=DELIM (default TAB)\n' +
    '  -s, --only-delimited  --complement  --output-delimiter=STRING';
  var p = entArgs('cut', args, io, usage, {
    bool: 's', val: 'bcfd',
    long: { bytes: 'b', characters: 'c', fields: 'f', delimiter: 'd',
            'only-delimited': 's', complement: '!complement',
            'output-delimiter': '=outDelim' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var mode = p.opts.b ? 'b' : p.opts.c ? 'c' : p.opts.f ? 'f' : null;
  if (!mode) {
    io.writeErr('cut: you must specify a list of bytes, characters, or fields\n');
    return 1;
  }
  var spec = entOptVal(p.opts, mode);
  if (!/^[\d,\-]+$/.test(spec)) {
    io.writeErr('cut: invalid list: ' + spec + '\n');
    return 1;
  }
  var delim = p.opts.d ? entOptVal(p.opts, 'd') : '\t';
  if (delim === '\\t') delim = '\t';
  var outDelim = p.opts.outDelim != null ? p.opts.outDelim : delim;
  var input = entReadInputs('cut', p.pos, sess, io);
  input.items.forEach(function (f) {
    linesOf(f.text).forEach(function (line) {
      if (mode === 'f') {
        if (line.indexOf(delim) < 0) {
          if (!p.opts.s) io.write(line + '\n');
          return;
        }
        var fields = line.split(delim);
        var range = entRangeSet(spec, fields.length);
        var picked = fields.filter(function (_v, idx) {
          var has = range.has(idx + 1);
          return p.opts.complement ? !has : has;
        });
        io.write(picked.join(outDelim) + '\n');
      } else {
        var chars = mode === 'b'
          ? Array.from(enc(line)).map(function (b) { return String.fromCharCode(b); })
          : Array.from(line);
        var r2 = entRangeSet(spec, chars.length);
        var out = chars.filter(function (_v, idx) {
          var has = r2.has(idx + 1);
          return p.opts.complement ? !has : has;
        }).join('');
        io.write(out + '\n');
      }
    });
  });
  return input.code;
}, true);
function entTrSet(s) {
  var out = [], i = 0;
  s = String(s == null ? '' : s);
  var classes = { '[:upper:]': 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
                  '[:lower:]': 'abcdefghijklmnopqrstuvwxyz',
                  '[:digit:]': '0123456789',
                  '[:alpha:]': 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
                  '[:alnum:]': 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
                  '[:space:]': ' \t\n\v\f\r', '[:blank:]': ' \t',
                  '[:punct:]': '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
                  '[:xdigit:]': '0123456789ABCDEFabcdef',
                  '[:cntrl:]': '', '[:print:]': '', '[:graph:]': '' };
  function pushStr(str) {
    for (var k = 0; k < str.length; k++) out.push(str.charAt(k));
  }
  while (i < s.length) {
    var matchedClass = null;
    Object.keys(classes).forEach(function (name) {
      if (s.indexOf(name, i) === i) matchedClass = name;
    });
    if (matchedClass) {
      if (matchedClass === '[:cntrl:]') {
        for (var c1 = 0; c1 < 32; c1++) out.push(String.fromCharCode(c1));
        out.push('\x7f');
      } else if (matchedClass === '[:print:]' || matchedClass === '[:graph:]') {
        for (var c2 = matchedClass === '[:print:]' ? 32 : 33; c2 < 127; c2++) {
          out.push(String.fromCharCode(c2));
        }
      } else pushStr(classes[matchedClass]);
      i += matchedClass.length;
      continue;
    }
    var ch;
    if (s.charAt(i) === '\\' && i + 1 < s.length) {
      var n = s.charAt(i + 1);
      var esc = { n: '\n', t: '\t', r: '\r', '\\': '\\', a: '\x07',
                  b: '\b', f: '\f', v: '\v' };
      if (/[0-7]/.test(n)) {
        var oct = s.slice(i + 1).match(/^[0-7]{1,3}/)[0];
        ch = String.fromCharCode(parseInt(oct, 8));
        i += 1 + oct.length;
      } else { ch = esc[n] != null ? esc[n] : n; i += 2; }
    } else { ch = s.charAt(i); i++; }
    if (s.charAt(i) === '[' && s.charAt(i + 1) === '*') {
      var close = s.indexOf(']', i);
      if (close > 0) {
        var countSpec = s.slice(i + 2, close);
        var count = countSpec === '' ? 0
          : countSpec.charAt(0) === '0' ? parseInt(countSpec, 8)
          : Number(countSpec);
        for (var r = 0; r < count; r++) out.push(ch);
        i = close + 1;
        continue;
      }
    }
    if (s.charAt(i) === '-' && i + 1 < s.length && s.charAt(i + 1) !== ']') {
      var endCh, adv = 2;
      if (s.charAt(i + 1) === '\\' && i + 2 < s.length) {
        var esc2 = { n: '\n', t: '\t', r: '\r', '\\': '\\' };
        endCh = esc2[s.charAt(i + 2)] || s.charAt(i + 2);
        adv = 3;
      } else endCh = s.charAt(i + 1);
      var lo = ch.charCodeAt(0), hi = endCh.charCodeAt(0);
      if (lo <= hi) {
        for (var c = lo; c <= hi; c++) out.push(String.fromCharCode(c));
      } else out.push(ch, '-', endCh);
      i += adv;
      continue;
    }
    out.push(ch);
  }
  return out;
}
entReg('tr', function (args, sess, io) {
  var usage = 'Usage: tr [OPTION]... SET1 [SET2]\n' +
    'Translate, squeeze, or delete characters from stdin.\n' +
    '  -d, --delete  -s, --squeeze-repeats  -c, -C, --complement\n' +
    '  -t, --truncate-set1\n' +
    'SETs support ranges (a-z), escapes (\\n \\t) and classes ([:upper:]).';
  var p = entArgs('tr', args, io, usage, {
    bool: 'ds cCt'.replace(/ /g, ''),
    long: { delete: 'd', 'squeeze-repeats': 's', complement: 'c',
            'truncate-set1': 't' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length || p.pos.length > 2) {
    io.writeErr('tr: missing operand\n');
    return 1;
  }
  if (!p.opts.d && !p.opts.s && p.pos.length < 2) {
    io.writeErr('tr: missing operand after ' + p.pos[0] + '\n');
    return 1;
  }
  var set1 = entTrSet(p.pos[0]);
  var set2 = p.pos[1] != null ? entTrSet(p.pos[1]) : [];
  if (p.opts.t && set2.length && set1.length > set2.length) {
    set1 = set1.slice(0, set2.length);
  }
  var inSet1 = {};
  set1.forEach(function (c) { inSet1[c] = true; });
  var input = io.stdin || '', out = '', prev = null;
  for (var i = 0; i < input.length; i++) {
    var ch = input.charAt(i);
    var member = !!inSet1[ch];
    if (p.opts.c || p.opts.C) member = !member;
    var emit = ch;
    if (member) {
      if (p.opts.d) continue;
      if (set2.length) {
        var idx = (p.opts.c || p.opts.C) ? set2.length - 1 : set1.indexOf(ch);
        emit = set2[Math.min(idx, set2.length - 1)];
      }
    }
    if (p.opts.s) {
      var squeezeSet = set2.length ? set2 : set1;
      var squeezeMember = squeezeSet.indexOf(emit) >= 0 ||
        ((p.opts.c || p.opts.C) && !set2.length && !inSet1[emit]);
      if (squeezeMember && prev === emit) continue;
    }
    out += emit;
    prev = emit;
  }
  io.write(out);
  return 0;
}, true);
entReg('tee', function (args, sess, io) {
  var usage = 'Usage: tee [OPTION]... [FILE]...\n' +
    'Copy stdin to each FILE and to stdout.\n' +
    '  -a, --append  -i, --ignore-interrupts';
  var p = entArgs('tee', args, io, usage, {
    bool: 'ai', long: { append: 'a', 'ignore-interrupts': 'i' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var text = io.stdin || '';
  io.write(text);
  var code = 0;
  p.pos.forEach(function (f) {
    if (f === '-') return;
    if (!entWriteFile('tee', f, text, sess, io, !!p.opts.a)) code = 1;
  });
  return code;
});

function entGrepImpl(prog, args, sess, io, forceMode) {
  var usage = 'Usage: ' + prog + ' [OPTION]... PATTERN [FILE]...\n' +
    'Search for PATTERN in each FILE (stdin if none or -).\n' +
    '  -E extended regexp  -F fixed strings  -i ignore case  -v invert\n' +
    '  -n line number  -c count  -l files with matches  -L files without\n' +
    '  -r recursive (no symlink dirs)  -R recursive following links\n' +
    '  -w word match  -x whole line  -o only matching  -q quiet\n' +
    '  -A N/-B N/-C N context  -m N max matches  -e PATTERN  -f FILE\n' +
    '  -H with filename  -h no filename  -s no error messages  -a text\n' +
    '  --include=GLOB  --exclude=GLOB  Exit 0 match, 1 none, 2 error.';
  var p = entArgs(prog, args, io, usage, {
    bool: 'EFivnclLrRwxoqHhsa', val: 'ABCmef',
    long: { 'extended-regexp': 'E', 'fixed-strings': 'F',
            'ignore-case': 'i', 'invert-match': 'v', 'line-number': 'n',
            count: 'c', 'files-with-matches': 'l',
            'files-without-match': 'L', recursive: 'r', 'word-regexp': 'w',
            'line-regexp': 'x', 'only-matching': 'o', quiet: 'q',
            'with-filename': 'H', 'no-filename': 'h',
            'no-messages': 's', text: 'a', 'after-context': 'A',
            'before-context': 'B', context: 'C', 'max-count': 'm',
            regexp: 'e', file: 'f', include: '=include',
            exclude: '=exclude', 'exclude-dir': '=excludeDir',
            color: '=color' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var patterns = (p.opts.e || []).slice();
  if (p.opts.f) {
    for (var fi = 0; fi < p.opts.f.length; fi++) {
      var pf = entRead(p.opts.f[fi], sess.cwd);
      if (pf == null) {
        io.writeErr(prog + ': ' + p.opts.f[fi] + ': No such file or directory\n');
        return 2;
      }
      patterns.push.apply(patterns, linesOf(dec(pf)));
    }
  }
  var files = p.pos.slice();
  if (!patterns.length) {
    if (!files.length) { io.writeErr('Usage: ' + prog + ' PATTERN [FILE]...\n'); return 2; }
    patterns.push(files.shift());
  }
  var mode = forceMode || (p.opts.F ? 'F' : p.opts.E ? 'E' : 'BRE');
  var regexes;
  try {
    regexes = patterns.map(function (pat) {
      return entRegex(pat, { fixed: mode === 'F', extended: mode === 'E',
                             ignoreCase: !!p.opts.i, word: !!p.opts.w,
                             line: !!p.opts.x, global: !!p.opts.o });
    });
  } catch (e) {
    io.writeErr(prog + ': ' + e.message + '\n');
    return 2;
  }
  var after = Number(entOptVal(p.opts, 'A', entOptVal(p.opts, 'C', 0))) || 0;
  var before = Number(entOptVal(p.opts, 'B', entOptVal(p.opts, 'C', 0))) || 0;
  var maxCount = p.opts.m ? Number(entOptVal(p.opts, 'm')) : Infinity;
  var recursive = !!(p.opts.r || p.opts.R);
  if (!files.length) files = [recursive ? '.' : '-'];
  var targets = [], hadError = false;
  files.forEach(function (f) {
    if (f === '-') { targets.push({ name: '-', text: io.stdin || '', bytes: enc(io.stdin || '') }); return; }
    var st = entStat(f, sess.cwd);
    if (!st) {
      if (!p.opts.s) io.writeErr(prog + ': ' + f + ': No such file or directory\n');
      hadError = true; return;
    }
    if (st.type === 'dir') {
      if (!recursive) {
        if (!p.opts.s) io.writeErr(prog + ': ' + f + ': Is a directory\n');
        hadError = true; return;
      }
      entWalk(f, sess, { followLinks: !!p.opts.R, skipVirtual: true })
        .forEach(function (e) {
          if (!e.stat || e.stat.type !== 'file') return;
          if (e.lstat.type === 'link' && !p.opts.R && e.depth > 0) return;
          var base = baseName(e.path);
          if (p.opts.include && !entGlobRe(p.opts.include).test(base)) return;
          if (p.opts.exclude && entGlobRe(p.opts.exclude).test(base)) return;
          if (p.opts.excludeDir &&
              e.display.split('/').indexOf(p.opts.excludeDir) >= 0) return;
          targets.push({ name: e.display, path: e.path, stat: e.stat });
        });
      return;
    }
    targets.push({ name: f, path: normPath(f, sess.cwd), stat: st });
  });
  var showName = p.opts.H || (!p.opts.h && (targets.length > 1 || recursive));
  var anyMatch = false;
  for (var ti = 0; ti < targets.length; ti++) {
    var t = targets[ti];
    if (t.bytes == null) {
      if (t.stat && !entCan(sess, t.stat, 4)) {
        if (!p.opts.s) entDeny(prog, t.name, io);
        hadError = true; continue;
      }
      t.bytes = entRead(t.path);
      if (t.bytes == null) { hadError = true; continue; }
      t.text = dec(t.bytes);
    }
    var isBinary = t.bytes.indexOf(0) >= 0;
    var lines = linesOf(t.text);
    var matchIdx = [];
    lines.forEach(function (line, idx) {
      var hit = regexes.some(function (re) { re.lastIndex = 0; return re.test(line); });
      if (p.opts.v) hit = !hit;
      if (hit) matchIdx.push(idx);
    });
    if (matchIdx.length) anyMatch = true;
    if (p.opts.q) {
      if (anyMatch) return 0;
      continue;
    }
    if (p.opts.l) { if (matchIdx.length) io.write(t.name + '\n'); continue; }
    if (p.opts.L) { if (!matchIdx.length) io.write(t.name + '\n'); continue; }
    if (p.opts.c) {
      io.write((showName ? t.name + ':' : '') +
               Math.min(matchIdx.length, maxCount) + '\n');
      continue;
    }
    if (!matchIdx.length) continue;
    if (isBinary && !p.opts.a && !p.opts.o) {
      io.write('Binary file ' + t.name + ' matches\n');
      continue;
    }
    var limited = matchIdx.slice(0, maxCount);
    if (p.opts.o && !p.opts.v) {
      limited.forEach(function (idx) {
        regexes.forEach(function (re) {
          re.lastIndex = 0;
          var m;
          while ((m = re.exec(lines[idx])) !== null) {
            io.write((showName ? t.name + ':' : '') +
                     (p.opts.n ? (idx + 1) + ':' : '') + m[0] + '\n');
            if (m[0] === '') re.lastIndex++;
          }
        });
      });
      continue;
    }
    var emit = {};
    limited.forEach(function (idx) {
      for (var k = Math.max(0, idx - before);
           k <= Math.min(lines.length - 1, idx + after); k++) emit[k] = true;
    });
    var matchSet = {};
    limited.forEach(function (idx) { matchSet[idx] = true; });
    var prev = null;
    Object.keys(emit).map(Number).sort(function (a, b) { return a - b; })
      .forEach(function (idx) {
        if (prev != null && idx > prev + 1 && (before || after)) io.write('--\n');
        var sep = matchSet[idx] ? ':' : '-';
        io.write((showName ? t.name + sep : '') +
                 (p.opts.n ? (idx + 1) + sep : '') + lines[idx] + '\n');
        prev = idx;
      });
  }
  if (hadError) return 2;
  return anyMatch ? 0 : 1;
}
entReg('grep', function (a, s, io) { return entGrepImpl('grep', a, s, io); }, true);
entReg('egrep', function (a, s, io) { return entGrepImpl('egrep', a, s, io, 'E'); });
entReg('fgrep', function (a, s, io) { return entGrepImpl('fgrep', a, s, io, 'F'); });
/* ---- sed ---- */
function entSedParse(script, extended) {
  var cmds = [], i = 0, s = String(script);
  function parseAddr() {
    var c = s.charAt(i);
    if (/\d/.test(c)) {
      var m = s.slice(i).match(/^\d+/);
      i += m[0].length;
      return { line: Number(m[0]) };
    }
    if (c === '$') { i++; return { last: true }; }
    if (c === '/' || c === '\\') {
      var delim = '/';
      if (c === '\\') { delim = s.charAt(i + 1); i += 2; } else i++;
      var pat = '';
      while (i < s.length && s.charAt(i) !== delim) {
        if (s.charAt(i) === '\\' && i + 1 < s.length) {
          pat += s.charAt(i) + s.charAt(i + 1); i += 2;
        } else pat += s.charAt(i++);
      }
      i++;
      var flags = '';
      while (i < s.length && /[iI]/.test(s.charAt(i))) flags += s.charAt(i++);
      return { re: entRegex(pat, { extended: extended,
                                   ignoreCase: flags.indexOf('i') >= 0 }) };
    }
    return null;
  }
  function parseDelimited(delim) {
    if (!delim) { delim = s.charAt(i); i++; }
    var out = '';
    while (i < s.length && s.charAt(i) !== delim) {
      if (s.charAt(i) === '\\' && i + 1 < s.length) {
        out += s.charAt(i) + s.charAt(i + 1); i += 2;
      } else out += s.charAt(i++);
    }
    i++;
    return out;
  }
  while (i < s.length) {
    while (i < s.length && /[\s;]/.test(s.charAt(i))) i++;
    if (i >= s.length) break;
    if (s.charAt(i) === '#') {
      while (i < s.length && s.charAt(i) !== '\n') i++;
      continue;
    }
    var addr1 = parseAddr(), addr2 = null;
    if (addr1 && s.charAt(i) === ',') { i++; addr2 = parseAddr(); }
    while (s.charAt(i) === ' ') i++;
    var negate = false;
    if (s.charAt(i) === '!') { negate = true; i++; }
    while (s.charAt(i) === ' ') i++;
    var cmd = s.charAt(i); i++;
    var entry = { addr1: addr1, addr2: addr2, negate: negate, cmd: cmd,
                  inRange: false };
    if (cmd === 's') {
      var sDelim = s.charAt(i); i++;
      entry.pattern = parseDelimited(sDelim);
      entry.replacement = parseDelimited(sDelim);
      entry.flags = '';
      while (i < s.length && /[a-zA-Z0-9]/.test(s.charAt(i))) entry.flags += s.charAt(i++);
      entry.re = entRegex(entry.pattern, {
        extended: extended, ignoreCase: entry.flags.indexOf('i') >= 0,
        global: entry.flags.indexOf('g') >= 0 ||
                /\d/.test(entry.flags) });
    } else if (cmd === 'y') {
      var yDelim = s.charAt(i); i++;
      entry.from = entTrSet(parseDelimited(yDelim));
      entry.to = entTrSet(parseDelimited(yDelim));
    } else if (cmd === 'a' || cmd === 'i' || cmd === 'c') {
      if (s.charAt(i) === '\\') i++;
      while (s.charAt(i) === ' ') i++;
      var start = i;
      while (i < s.length && s.charAt(i) !== '\n') i++;
      entry.text = s.slice(start, i);
    } else if (cmd === 'r' || cmd === 'w') {
      while (s.charAt(i) === ' ') i++;
      var st2 = i;
      while (i < s.length && s.charAt(i) !== '\n' && s.charAt(i) !== ';') i++;
      entry.file = s.slice(st2, i).trim();
    } else if ('pdq=nNhHgGx'.indexOf(cmd) < 0) {
      throw new Error("unknown command: '" + cmd + "'");
    }
    cmds.push(entry);
  }
  return cmds;
}
function entSedReplacement(template, match) {
  var out = '', mode = null, nextMode = null;
  for (var i = 0; i < template.length; i++) {
    var c = template.charAt(i), piece = '';
    if (c === '&') piece = match[0];
    else if (c === '\\' && i + 1 < template.length) {
      var n = template.charAt(i + 1); i++;
      if (/[1-9]/.test(n)) piece = match[Number(n)] || '';
      else if (n === '&') piece = '&';
      else if (n === '\\') piece = '\\';
      else if (n === 'n') piece = '\n';
      else if (n === 't') piece = '\t';
      else if (n === 'U') { mode = 'upper'; continue; }
      else if (n === 'L') { mode = 'lower'; continue; }
      else if (n === 'E') { mode = null; continue; }
      else if (n === 'u') { nextMode = 'upper'; continue; }
      else if (n === 'l') { nextMode = 'lower'; continue; }
      else piece = n;
    } else piece = c;
    if (nextMode && piece) {
      piece = nextMode === 'upper'
        ? piece.charAt(0).toUpperCase() + piece.slice(1)
        : piece.charAt(0).toLowerCase() + piece.slice(1);
      nextMode = null;
    } else if (mode === 'upper') piece = piece.toUpperCase();
    else if (mode === 'lower') piece = piece.toLowerCase();
    out += piece;
  }
  return out;
}
entReg('sed', function (args, sess, io) {
  var usage = 'Usage: sed [OPTION]... SCRIPT [FILE]...\n' +
    'Stream editor: s/RE/REPL/[gpiN], y/SET1/SET2/, p d q = n N,\n' +
    'h H g G x, a/i/c text, r file; addresses N, $, /RE/, ranges, !.\n' +
    '  -n, --quiet  suppress automatic printing\n' +
    '  -e SCRIPT  add script  -f FILE  script file\n' +
    '  -E, -r  extended regexps (default basic)\n' +
    '  -i[SUFFIX]  edit files in place';
  var scripts = [], files = [], quiet = false, extended = false;
  var inPlace = null, i;
  for (i = 0; i < args.length; i++) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a === '-n' || a === '--quiet' || a === '--silent') quiet = true;
    else if (a === '-E' || a === '-r' || a === '--regexp-extended') extended = true;
    else if (a === '-e') scripts.push(String(args[++i] || ''));
    else if (a.indexOf('-e') === 0 && a.length > 2) scripts.push(a.slice(2));
    else if (a === '-f') {
      var sf = entRead(args[++i], sess.cwd);
      if (sf == null) {
        io.writeErr('sed: ' + args[i] + ': No such file or directory\n');
        return 2;
      }
      scripts.push(dec(sf));
    } else if (a === '-i') inPlace = '';
    else if (a.indexOf('-i') === 0 && a.length > 2) inPlace = a.slice(2);
    else if (a.indexOf('--in-place') === 0) {
      inPlace = a.indexOf('=') >= 0 ? a.slice(a.indexOf('=') + 1) : '';
    } else if (a === '--') { files.push.apply(files, args.slice(i + 1)); break; }
    else if (a.charAt(0) === '-' && a !== '-' && !scripts.length &&
             /^-[nEr]+$/.test(a)) {
      if (a.indexOf('n') >= 0) quiet = true;
      if (a.indexOf('E') >= 0 || a.indexOf('r') >= 0) extended = true;
    } else if (a.charAt(0) === '-' && a !== '-' && !scripts.length) {
      io.writeErr("sed: invalid option -- '" + a.charAt(1) + "'\n");
      return 2;
    } else if (!scripts.length) scripts.push(a);
    else files.push(a);
  }
  if (!scripts.length) { io.writeErr('sed: no script\n'); return 2; }
  var cmds;
  try {
    cmds = [];
    scripts.forEach(function (sc) {
      cmds.push.apply(cmds, entSedParse(sc, extended));
    });
  } catch (e) {
    io.writeErr('sed: ' + e.message + '\n');
    return 2;
  }
  if (inPlace != null && !files.length) {
    io.writeErr('sed: -i requires file arguments\n');
    return 2;
  }
  var input = entReadInputs('sed', files, sess, io, { errorCode: 2 });
  var code = input.code;
  input.items.forEach(function (f) {
    cmds.forEach(function (c) { c.inRange = false; });
    var lines = linesOf(f.text), out = [], hold = '', quit = false;
    function addrHit(addr, lineNo, line) {
      if (!addr) return false;
      if (addr.line != null) return lineNo === addr.line;
      if (addr.last) return lineNo === lines.length;
      if (addr.re) { addr.re.lastIndex = 0; return addr.re.test(line); }
      return false;
    }
    for (var li = 0; li < lines.length && !quit; li++) {
      var lineNo = li + 1, pattern = lines[li], deleted = false;
      var printAfter = !quiet, appends = [];
      for (var ci = 0; ci < cmds.length; ci++) {
        var c = cmds[ci], selected;
        if (!c.addr1) selected = true;
        else if (!c.addr2) selected = addrHit(c.addr1, lineNo, pattern);
        else if (!c.inRange) {
          selected = addrHit(c.addr1, lineNo, pattern);
          if (selected) {
            var endNow = c.addr2.line != null && c.addr2.line <= lineNo;
            c.inRange = !endNow;
          }
        } else {
          selected = true;
          if (addrHit(c.addr2, lineNo, pattern)) c.inRange = false;
        }
        if (c.negate) selected = !selected;
        if (!selected) continue;
        switch (c.cmd) {
          case 'p': out.push(pattern); break;
          case 'd': deleted = true; ci = cmds.length; break;
          case 'q':
            if (printAfter) out.push(pattern);
            appends.forEach(function (x) { out.push(x); });
            quit = true; deleted = true; ci = cmds.length; break;
          case '=': out.push(String(lineNo)); break;
          case 'n':
            if (printAfter) out.push(pattern);
            appends.forEach(function (x) { out.push(x); });
            appends = [];
            if (li + 1 < lines.length) { li++; lineNo = li + 1; pattern = lines[li]; }
            else deleted = true;
            break;
          case 'N':
            if (li + 1 < lines.length) { li++; pattern += '\n' + lines[li]; }
            break;
          case 'h': hold = pattern; break;
          case 'H': hold += '\n' + pattern; break;
          case 'g': pattern = hold; break;
          case 'G': pattern += '\n' + hold; break;
          case 'x': { var tmp = pattern; pattern = hold; hold = tmp; break; }
          case 'a': appends.push(c.text); break;
          case 'i': out.push(c.text); break;
          case 'c':
            if (!c.addr2 || !c.inRange) out.push(c.text);
            deleted = true; ci = cmds.length; break;
          case 'r': {
            var rd = entRead(c.file, sess.cwd);
            if (rd != null) appends.push.apply(appends, linesOf(dec(rd)));
            break;
          }
          case 'y': {
            var mapped = '';
            for (var yi = 0; yi < pattern.length; yi++) {
              var yidx = c.from.indexOf(pattern.charAt(yi));
              mapped += yidx >= 0 && c.to[yidx] != null
                ? c.to[yidx] : pattern.charAt(yi);
            }
            pattern = mapped;
            break;
          }
          case 's': {
            var nth = Number((c.flags.match(/\d+/) || [0])[0]);
            var count = 0, changed = false;
            c.re.lastIndex = 0;
            pattern = pattern.replace(c.re, function () {
              var m = Array.prototype.slice.call(arguments, 0, -2);
              count++;
              if (nth && count !== nth && c.flags.indexOf('g') < 0) return m[0];
              if (nth && c.flags.indexOf('g') >= 0 && count < nth) return m[0];
              changed = true;
              return entSedReplacement(c.replacement, m);
            });
            if (changed && c.flags.indexOf('p') >= 0) out.push(pattern);
            break;
          }
        }
        if (quit) break;
      }
      if (!deleted && printAfter && !quit) out.push(pattern);
      appends.forEach(function (x) { out.push(x); });
    }
    var text = out.length ? out.join('\n') + '\n' : '';
    if (inPlace != null) {
      if (f.name === '-') { io.write(text); return; }
      if (inPlace) {
        if (!entWriteFile('sed', f.name + inPlace, f.text, sess, io)) code = 2;
      }
      if (!entWriteFile('sed', f.name, text, sess, io)) code = 2;
    } else io.write(text);
  });
  return code;
}, true);

/* ---- awk: small interpreter, no dynamic code generation ---- */
function entAwkLex(src) {
  var toks = [], i = 0, n = src.length, prev = null;
  function push(t, v) { var tok = { t: t, v: v }; toks.push(tok); prev = tok; }
  function regexAllowed() {
    if (!prev) return true;
    if (prev.t === 'num' || prev.t === 'str' || prev.t === 're') return false;
    if (prev.t === 'id') {
      return ['print', 'printf', 'return', 'case'].indexOf(prev.v) >= 0;
    }
    if (prev.t === 'op') return [')', ']', '++', '--'].indexOf(prev.v) < 0;
    return true;
  }
  while (i < n) {
    var c = src.charAt(i);
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '\\' && src.charAt(i + 1) === '\n') { i += 2; continue; }
    if (c === '#') { while (i < n && src.charAt(i) !== '\n') i++; continue; }
    if (c === '\n') { push('nl', '\n'); i++; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src.charAt(i + 1)))) {
      var nm = src.slice(i).match(/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/)[0];
      push('num', Number(nm)); i += nm.length; continue;
    }
    if (c === '"') {
      var str = ''; i++;
      while (i < n && src.charAt(i) !== '"') {
        if (src.charAt(i) === '\\' && i + 1 < n) {
          var e = src.charAt(i + 1);
          var esc = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"',
                      a: '\x07', b: '\b', f: '\f', v: '\v', '/': '/' };
          if (/[0-7]/.test(e)) {
            var oct = src.slice(i + 1).match(/^[0-7]{1,3}/)[0];
            str += String.fromCharCode(parseInt(oct, 8));
            i += 1 + oct.length;
          } else if (e === 'x') {
            var hex = src.slice(i + 2).match(/^[0-9a-fA-F]{1,2}/);
            str += hex ? String.fromCharCode(parseInt(hex[0], 16)) : 'x';
            i += 2 + (hex ? hex[0].length : 0);
          } else { str += esc[e] != null ? esc[e] : e; i += 2; }
        } else str += src.charAt(i++);
      }
      if (i >= n) throw new Error('unterminated string');
      i++; push('str', str); continue;
    }
    if (c === '/' && regexAllowed() && src.charAt(i + 1) !== '=') {
      var re = '', inClass = false; i++;
      while (i < n && (src.charAt(i) !== '/' || inClass)) {
        var rc = src.charAt(i);
        if (rc === '\\' && i + 1 < n) { re += rc + src.charAt(i + 1); i += 2; continue; }
        if (rc === '[') inClass = true;
        if (rc === ']') inClass = false;
        if (rc === '\n') throw new Error('unterminated regexp');
        re += rc; i++;
      }
      if (i >= n) throw new Error('unterminated regexp');
      i++; push('re', re); continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      var id = src.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/)[0];
      push('id', id); i += id.length; continue;
    }
    var three = src.slice(i, i + 3), two = src.slice(i, i + 2);
    if (three === '**=') { push('op', '^='); i += 3; continue; }
    if (['++', '--', '+=', '-=', '*=', '/=', '%=', '^=', '**', '==', '!=',
         '<=', '>=', '&&', '||', '!~', '>>'].indexOf(two) >= 0) {
      push('op', two === '**' ? '^' : two); i += 2; continue;
    }
    if ('+-*/%^<>=!~?:,;(){}[]$'.indexOf(c) >= 0) { push('op', c); i++; continue; }
    throw new Error('unexpected character: ' + c);
  }
  toks.push({ t: 'eof', v: '' });
  return toks;
}
function entAwkParse(src) {
  var toks = entAwkLex(src), pos = 0, noGt = 0;
  function peek(k) { return toks[Math.min(pos + (k || 0), toks.length - 1)]; }
  function next() { return toks[pos++]; }
  function isOp(v, k) { var t = peek(k); return t.t === 'op' && t.v === v; }
  function isId(v, k) { var t = peek(k); return t.t === 'id' && t.v === v; }
  function expectOp(v) {
    if (!isOp(v)) throw new Error("expected '" + v + "', got '" + peek().v + "'");
    next();
  }
  function skipNl() { while (peek().t === 'nl') pos++; }
  function skipSep() { while (peek().t === 'nl' || isOp(';')) pos++; }
  function parseProgram() {
    var rules = [], functions = {};
    skipSep();
    while (peek().t !== 'eof') {
      if (isId('function') || isId('func')) {
        next();
        var name = next().v, params = [];
        expectOp('(');
        while (!isOp(')')) {
          params.push(next().v);
          if (isOp(',')) next(); else break;
        }
        expectOp(')');
        skipNl();
        functions[name] = { params: params, body: parseBlock() };
      } else if (isId('BEGIN') || isId('END') || isId('BEGINFILE') ||
                 isId('ENDFILE')) {
        var kind = next().v.toLowerCase();
        skipNl();
        rules.push({ kind: kind, body: parseBlock() });
      } else {
        var pattern = null, pattern2 = null;
        if (!isOp('{')) {
          pattern = parseExpr();
          if (isOp(',')) { next(); pattern2 = parseExpr(); }
        }
        skipNl();
        var body = isOp('{') ? parseBlock() : null;
        rules.push({ kind: 'main', pattern: pattern, pattern2: pattern2,
                     body: body, inRange: false });
      }
      skipSep();
    }
    return { rules: rules, functions: functions };
  }
  function parseBlock() {
    expectOp('{');
    var stmts = [];
    skipSep();
    while (!isOp('}')) {
      if (peek().t === 'eof') throw new Error("missing '}'");
      stmts.push(parseStmt());
      skipSep();
    }
    expectOp('}');
    return stmts;
  }
  function parseStmt() {
    skipNl();
    if (isOp('{')) return ['block', parseBlock()];
    if (isId('if')) {
      next(); expectOp('('); var c = parseExpr(); expectOp(')');
      skipNl();
      var then = parseStmt(), els = null;
      var save = pos; skipSep();
      if (isId('else')) { next(); skipNl(); els = parseStmt(); }
      else pos = save;
      return ['if', c, then, els];
    }
    if (isId('while')) {
      next(); expectOp('('); var wc = parseExpr(); expectOp(')');
      skipNl();
      return ['while', wc, parseStmt()];
    }
    if (isId('do')) {
      next(); skipNl();
      var db = parseStmt();
      skipSep();
      if (!isId('while')) throw new Error('do without while');
      next(); expectOp('('); var dc = parseExpr(); expectOp(')');
      return ['do', db, dc];
    }
    if (isId('for')) {
      next(); expectOp('(');
      if (peek().t === 'id' && isId('in', 1)) {
        var varName = next().v; next();
        var arrName = next().v;
        expectOp(')'); skipNl();
        return ['forin', varName, arrName, parseStmt()];
      }
      var init = isOp(';') ? null : parseSimple();
      expectOp(';');
      var cond = isOp(';') ? null : parseExpr();
      expectOp(';');
      var incr = isOp(')') ? null : parseSimple();
      expectOp(')'); skipNl();
      return ['for', init, cond, incr, parseStmt()];
    }
    if (isId('break')) { next(); return ['break']; }
    if (isId('continue')) { next(); return ['continue']; }
    if (isId('next')) { next(); return ['next']; }
    if (isId('exit')) {
      next();
      var has = !(peek().t === 'nl' || isOp(';') || isOp('}'));
      return ['exit', has ? parseExpr() : null];
    }
    if (isId('return')) {
      next();
      var hasR = !(peek().t === 'nl' || isOp(';') || isOp('}'));
      return ['return', hasR ? parseExpr() : null];
    }
    if (isId('delete')) {
      next();
      var dn = next().v, key = null;
      if (isOp('[')) { next(); key = parseExprList(); expectOp(']'); }
      return ['delete', dn, key];
    }
    if (isId('print') || isId('printf')) {
      var which = next().v, exprs = [], redir = null;
      if (!(peek().t === 'nl' || isOp(';') || isOp('}') ||
            isOp('>') || isOp('>>'))) {
        noGt++;
        exprs = parseExprList();
        noGt--;
      }
      if (isOp('>') || isOp('>>')) {
        var op = next().v;
        redir = { append: op === '>>', file: parsePrimary() };
      }
      return [which, exprs, redir];
    }
    return ['expr', parseExpr()];
  }
  function parseSimple() {
    if (isId('print') || isId('printf')) return parseStmt();
    return ['expr', parseExpr()];
  }
  function parseExprList() {
    var list = [parseExpr()];
    while (isOp(',')) { next(); skipNl(); list.push(parseExpr()); }
    return list;
  }
  function parseExpr() { return parseAssign(); }
  function parseAssign() {
    var left = parseTernary();
    var t = peek();
    if (t.t === 'op' && ['=', '+=', '-=', '*=', '/=', '%=', '^='].indexOf(t.v) >= 0) {
      next();
      return ['assign', t.v, left, parseAssign()];
    }
    return left;
  }
  function parseTernary() {
    var c = parseOr();
    if (isOp('?')) {
      next(); skipNl();
      var a = parseExpr();
      expectOp(':');
      return ['tern', c, a, parseTernary()];
    }
    return c;
  }
  function parseOr() {
    var l = parseAnd();
    while (isOp('||')) { next(); skipNl(); l = ['bin', '||', l, parseAnd()]; }
    return l;
  }
  function parseAnd() {
    var l = parseMatch();
    while (isOp('&&')) { next(); skipNl(); l = ['bin', '&&', l, parseMatch()]; }
    return l;
  }
  function parseMatch() {
    var l = parseCompare();
    while (isOp('~') || isOp('!~') || isId('in')) {
      var op = next().v;
      skipNl();
      if (op === 'in') {
        var arr = next().v;
        l = ['in', l, arr];
      } else l = ['bin', op, l, parseCompare()];
    }
    return l;
  }
  function parseCompare() {
    var l = parseConcat();
    while (peek().t === 'op' &&
           ['==', '!=', '<', '<=', '>', '>='].indexOf(peek().v) >= 0 &&
           !(noGt && (peek().v === '>' || peek().v === '>='))) {
      var op = next().v;
      skipNl();
      l = ['bin', op, l, parseConcat()];
    }
    return l;
  }
  function startsPrimary() {
    var t = peek();
    return t.t === 'num' || t.t === 'str' || t.t === 're' ||
      (t.t === 'id' && ['if', 'else', 'while', 'do', 'for', 'in', 'break',
                        'continue', 'next', 'exit', 'return', 'delete',
                        'BEGIN', 'END'].indexOf(t.v) < 0) ||
      isOp('$') || isOp('(');
  }
  function parseConcat() {
    var l = parseAdd();
    while (startsPrimary()) l = ['bin', 'cat', l, parseAdd()];
    return l;
  }
  function parseAdd() {
    var l = parseMul();
    while (isOp('+') || isOp('-')) {
      var op = next().v; skipNl();
      l = ['bin', op, l, parseMul()];
    }
    return l;
  }
  function parseMul() {
    var l = parseUnary();
    while (isOp('*') || isOp('/') || isOp('%')) {
      var op = next().v; skipNl();
      l = ['bin', op, l, parseUnary()];
    }
    return l;
  }
  function parseUnary() {
    if (isOp('-') || isOp('+') || isOp('!')) {
      var op = next().v;
      return ['un', op, parseUnary()];
    }
    if (isOp('++') || isOp('--')) {
      var op2 = next().v;
      return ['pre', op2, parseUnary()];
    }
    return parsePow();
  }
  function parsePow() {
    var l = parsePostfix();
    if (isOp('^')) { next(); return ['bin', '^', l, parseUnary()]; }
    return l;
  }
  function parsePostfix() {
    var e = parsePrimary();
    if (isOp('++') || isOp('--')) return ['post', next().v, e];
    return e;
  }
  function parsePrimary() {
    var t = next();
    if (t.t === 'num') return ['num', t.v];
    if (t.t === 'str') return ['str', t.v];
    if (t.t === 're') return ['re', t.v];
    if (t.t === 'op' && t.v === '$') return ['field', parseUnary()];
    if (t.t === 'op' && t.v === '(') {
      skipNl();
      var e = parseExpr();
      /* (a, b) in arr multi-key */
      if (isOp(',')) {
        var parts = [e];
        while (isOp(',')) { next(); parts.push(parseExpr()); }
        expectOp(')');
        return ['multikey', parts];
      }
      expectOp(')');
      return e;
    }
    if (t.t === 'id') {
      if (isOp('(')) {
        next(); skipNl();
        var args = [];
        if (!isOp(')')) args = parseExprList();
        expectOp(')');
        return ['call', t.v, args];
      }
      if (isOp('[')) {
        next(); skipNl();
        var keys = parseExprList();
        expectOp(']');
        return ['index', t.v, keys];
      }
      return ['var', t.v];
    }
    throw new Error("unexpected token '" + t.v + "'");
  }
  return parseProgram();
}
function entAwkRun(prog, inputs, sess, io) {
  var env = { vars: { FS: ' ', OFS: ' ', ORS: '\n', RS: '\n', NR: 0, FNR: 0,
                       NF: 0, FILENAME: '', SUBSEP: '\x1c', RSTART: 0,
                       RLENGTH: -1, OFMT: '%.6g', CONVFMT: '%.6g' },
              arrays: {}, fields: [], record: '', out: '',
              outFiles: {}, exitCode: null, exiting: false,
              functions: prog.functions, sess: sess, io: io, depth: 0 };
  function isNumLike(v) {
    return typeof v === 'number' ||
      (typeof v === 'string' && v.trim() !== '' &&
       /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(v.trim()));
  }
  function toNum(v) {
    if (typeof v === 'number') return v;
    var n = parseFloat(v);
    return isNaN(n) ? 0 : n;
  }
  function toStr(v) {
    if (v == null) return '';
    if (typeof v === 'number') {
      if (Number.isInteger(v) && Math.abs(v) < 1e15) return String(v);
      return entSprintf(env.vars.OFMT || '%.6g', [v]);
    }
    return String(v);
  }
  function truthy(v) {
    return typeof v === 'number' ? v !== 0 && !isNaN(v) : String(v) !== '';
  }
  function regexOf(v, node) {
    var src = node && node[0] === 're' ? node[1] : toStr(v);
    return new RegExp(entPosixClasses(src));
  }
  function splitFields(text) {
    var fs = env.vars.FS;
    if (text === '') return [];
    if (fs === ' ') return text.trim() === '' ? [] : text.trim().split(/\s+/);
    if (fs === '') return Array.from(text);
    if (fs.length === 1) return text.split(fs);
    return text.split(new RegExp(entPosixClasses(fs)));
  }
  function setRecord(text) {
    env.record = text;
    env.fields = splitFields(text);
    env.vars.NF = env.fields.length;
  }
  function rebuild() {
    env.record = env.fields.join(env.vars.OFS);
    env.vars.NF = env.fields.length;
  }
  function getTarget(node) {
    if (node[0] === 'var') {
      return env.vars[node[1]] == null ? '' : env.vars[node[1]];
    }
    if (node[0] === 'field') {
      var n = Math.trunc(toNum(runExpr(node[1])));
      if (n === 0) return env.record;
      return env.fields[n - 1] == null ? '' : env.fields[n - 1];
    }
    if (node[0] === 'index') {
      var arr = env.arrays[node[1]] || {};
      var key = node[2].map(function (k) { return toStr(runExpr(k)); })
        .join(env.vars.SUBSEP);
      return arr[key] == null ? '' : arr[key];
    }
    throw new Error('not an assignable target');
  }
  function setTarget(node, value) {
    if (node[0] === 'var') {
      env.vars[node[1]] = value;
      if (node[1] === 'NF') {
        var nf = Math.max(0, Math.trunc(toNum(value)));
        while (env.fields.length < nf) env.fields.push('');
        env.fields.length = nf;
        rebuild();
      }
      return value;
    }
    if (node[0] === 'field') {
      var n = Math.trunc(toNum(runExpr(node[1])));
      if (n === 0) { setRecord(toStr(value)); return value; }
      if (n < 0) throw new Error('negative field index');
      while (env.fields.length < n) env.fields.push('');
      env.fields[n - 1] = toStr(value);
      rebuild();
      return value;
    }
    if (node[0] === 'index') {
      if (!env.arrays[node[1]]) env.arrays[node[1]] = {};
      var key = node[2].map(function (k) { return toStr(runExpr(k)); })
        .join(env.vars.SUBSEP);
      env.arrays[node[1]][key] = value;
      return value;
    }
    throw new Error('not an assignable target');
  }
  function emit(text, redir) {
    if (!redir) { env.out += text; return; }
    var file = toStr(runExpr(redir.file));
    if (!env.outFiles[file] || !redir.append && !env.outFiles[file].touched) {
      env.outFiles[file] = { text: '', append: redir.append, touched: true };
    }
    env.outFiles[file].text += text;
  }
  function runBlock(stmts) {
    for (var i = 0; i < stmts.length; i++) runStmt(stmts[i]);
  }
  function runStmt(stmt) {
    switch (stmt[0]) {
      case 'block': runBlock(stmt[1]); return;
      case 'expr': runExpr(stmt[1]); return;
      case 'if':
        if (truthy(runExpr(stmt[1]))) runStmt(stmt[2]);
        else if (stmt[3]) runStmt(stmt[3]);
        return;
      case 'while':
        while (truthy(runExpr(stmt[1]))) {
          try { runStmt(stmt[2]); }
          catch (e) {
            if (e && e.awkBreak) break;
            if (e && e.awkContinue) continue;
            throw e;
          }
        }
        return;
      case 'do':
        do {
          try { runStmt(stmt[1]); }
          catch (e) {
            if (e && e.awkBreak) break;
            if (!(e && e.awkContinue)) throw e;
          }
        } while (truthy(runExpr(stmt[2])));
        return;
      case 'for':
        if (stmt[1]) runStmt(stmt[1]);
        while (!stmt[2] || truthy(runExpr(stmt[2]))) {
          try { runStmt(stmt[4]); }
          catch (e) {
            if (e && e.awkBreak) break;
            if (!(e && e.awkContinue)) throw e;
          }
          if (stmt[3]) runStmt(stmt[3]);
        }
        return;
      case 'forin': {
        var arr = env.arrays[stmt[2]] || {};
        var keys = Object.keys(arr);
        for (var i = 0; i < keys.length; i++) {
          env.vars[stmt[1]] = keys[i];
          try { runStmt(stmt[3]); }
          catch (e) {
            if (e && e.awkBreak) break;
            if (e && e.awkContinue) continue;
            throw e;
          }
        }
        return;
      }
      case 'break': throw { awkBreak: true };
      case 'continue': throw { awkContinue: true };
      case 'next': throw { awkNext: true };
      case 'exit':
        env.exiting = true;
        if (stmt[1]) env.exitCode = Math.trunc(toNum(runExpr(stmt[1])));
        throw { awkExit: true };
      case 'return':
        throw { awkReturn: true, value: stmt[1] ? runExpr(stmt[1]) : '' };
      case 'delete':
        if (stmt[2]) {
          var key = stmt[2].map(function (k) { return toStr(runExpr(k)); })
            .join(env.vars.SUBSEP);
          if (env.arrays[stmt[1]]) delete env.arrays[stmt[1]][key];
        } else env.arrays[stmt[1]] = {};
        return;
      case 'print': {
        var text = stmt[1].length
          ? stmt[1].map(function (e) { return toStr(runExpr(e)); })
              .join(env.vars.OFS)
          : env.record;
        emit(text + env.vars.ORS, stmt[2]);
        return;
      }
      case 'printf': {
        if (!stmt[1].length) throw new Error('printf needs a format');
        var fmt = toStr(runExpr(stmt[1][0]));
        var vals = stmt[1].slice(1).map(function (e) { return runExpr(e); });
        emit(entSprintf(fmt, vals), stmt[2]);
        return;
      }
    }
  }
  function callBuiltin(name, argNodes) {
    function arg(i) { return argNodes[i] ? runExpr(argNodes[i]) : ''; }
    function argStr(i) { return toStr(arg(i)); }
    switch (name) {
      case 'length':
        if (!argNodes.length) return env.record.length;
        if (argNodes[0][0] === 'var' && env.arrays[argNodes[0][1]] &&
            env.vars[argNodes[0][1]] == null) {
          return Object.keys(env.arrays[argNodes[0][1]]).length;
        }
        return argStr(0).length;
      case 'substr': {
        var s = argStr(0), start = Math.trunc(toNum(arg(1)));
        if (start < 1) start = 1;
        return argNodes[2] ? s.slice(start - 1, start - 1 + Math.trunc(toNum(arg(2))))
                           : s.slice(start - 1);
      }
      case 'index': return argStr(0).indexOf(argStr(1)) + 1;
      case 'tolower': return argStr(0).toLowerCase();
      case 'toupper': return argStr(0).toUpperCase();
      case 'int': return Math.trunc(toNum(arg(0)));
      case 'sqrt': return Math.sqrt(toNum(arg(0)));
      case 'exp': return Math.exp(toNum(arg(0)));
      case 'log': return Math.log(toNum(arg(0)));
      case 'sin': return Math.sin(toNum(arg(0)));
      case 'cos': return Math.cos(toNum(arg(0)));
      case 'atan2': return Math.atan2(toNum(arg(0)), toNum(arg(1)));
      case 'rand': return Math.random();
      case 'srand': return 0;
      case 'sprintf':
        return entSprintf(argStr(0),
          argNodes.slice(1).map(function (e) { return runExpr(e); }));
      case 'match': {
        var re = regexOf(arg(1), argNodes[1]);
        var m = re.exec(argStr(0));
        if (!m) { env.vars.RSTART = 0; env.vars.RLENGTH = -1; return 0; }
        env.vars.RSTART = m.index + 1;
        env.vars.RLENGTH = m[0].length;
        return m.index + 1;
      }
      case 'split': {
        var str = argStr(0);
        var arrName = argNodes[1] && argNodes[1][0] === 'var'
          ? argNodes[1][1] : null;
        if (!arrName) throw new Error('split: second argument must be an array');
        var sep = argNodes[2] ? argStr(2) : env.vars.FS;
        var parts;
        if (str === '') parts = [];
        else if (sep === ' ') parts = str.trim().split(/\s+/);
        else if (sep === '') parts = Array.from(str);
        else if (sep.length === 1) parts = str.split(sep);
        else parts = str.split(new RegExp(entPosixClasses(sep)));
        env.arrays[arrName] = {};
        parts.forEach(function (part, idx) {
          env.arrays[arrName][String(idx + 1)] = part;
        });
        return parts.length;
      }
      case 'sub': case 'gsub': {
        var targetNode = argNodes[2] || ['field', ['num', 0]];
        var subject = toStr(getTarget(targetNode));
        var repl = argStr(1);
        var re2 = regexOf(arg(0), argNodes[0]);
        if (name === 'gsub') re2 = new RegExp(re2.source, 'g');
        var count = 0;
        var result = subject.replace(re2, function (whole) {
          count++;
          return repl.replace(/\\&/g, '\x01').replace(/&/g, whole)
                     .replace(/\x01/g, '&');
        });
        setTarget(targetNode, result);
        return count;
      }
      case 'system':
        throw new Error('system() is not available in this kernel');
      case 'close': return 0;
      case 'getline':
        throw new Error('getline is not supported');
      default: return undefined;
    }
  }
  function runExpr(node) {
    switch (node[0]) {
      case 'num': return node[1];
      case 'str': return node[1];
      case 're': return regexOf(null, node).test(env.record) ? 1 : 0;
      case 'var':
        if (node[1] === 'length') return env.record.length;
        return env.vars[node[1]] == null ? '' : env.vars[node[1]];
      case 'field': case 'index': return getTarget(node);
      case 'multikey':
        return node[1].map(function (e) { return toStr(runExpr(e)); })
          .join(env.vars.SUBSEP);
      case 'in': {
        var key = toStr(runExpr(node[1]));
        var arr = env.arrays[node[2]] || {};
        return Object.prototype.hasOwnProperty.call(arr, key) ? 1 : 0;
      }
      case 'un': {
        var v = runExpr(node[2]);
        if (node[1] === '-') return -toNum(v);
        if (node[1] === '+') return toNum(v);
        return truthy(v) ? 0 : 1;
      }
      case 'pre': case 'post': {
        var old = toNum(getTarget(node[2]));
        var updated = old + (node[1] === '++' ? 1 : -1);
        setTarget(node[2], updated);
        return node[0] === 'pre' ? updated : old;
      }
      case 'assign': {
        var value;
        if (node[1] === '=') value = runExpr(node[3]);
        else {
          var cur = toNum(getTarget(node[2]));
          var rhs = toNum(runExpr(node[3]));
          value = node[1] === '+=' ? cur + rhs
            : node[1] === '-=' ? cur - rhs
            : node[1] === '*=' ? cur * rhs
            : node[1] === '/=' ? cur / rhs
            : node[1] === '%=' ? cur % rhs
            : Math.pow(cur, rhs);
        }
        return setTarget(node[2], value);
      }
      case 'tern':
        return truthy(runExpr(node[1])) ? runExpr(node[2]) : runExpr(node[3]);
      case 'call': {
        var builtin = callBuiltin(node[1], node[2]);
        if (builtin !== undefined) return builtin;
        var fn = env.functions[node[1]];
        if (!fn) throw new Error('function ' + node[1] + ' is not defined');
        if (++env.depth > 200) throw new Error('awk recursion too deep');
        var saved = {};
        fn.params.forEach(function (param, idx) {
          saved[param] = { v: env.vars[param], a: env.arrays[param] };
          var argNode = node[2][idx];
          if (argNode && argNode[0] === 'var' && env.arrays[argNode[1]] &&
              env.vars[argNode[1]] == null) {
            env.arrays[param] = env.arrays[argNode[1]];
            delete env.vars[param];
          } else {
            env.vars[param] = argNode ? runExpr(argNode) : '';
            delete env.arrays[param];
          }
        });
        var result = '';
        try { runBlock(fn.body); }
        catch (e) {
          if (e && e.awkReturn) result = e.value;
          else { env.depth--; throw e; }
        }
        fn.params.forEach(function (param) {
          if (saved[param].v === undefined) delete env.vars[param];
          else env.vars[param] = saved[param].v;
          if (saved[param].a === undefined) delete env.arrays[param];
          else env.arrays[param] = saved[param].a;
        });
        env.depth--;
        return result;
      }
      case 'bin': {
        var op = node[1];
        if (op === '&&') {
          return truthy(runExpr(node[2])) && truthy(runExpr(node[3])) ? 1 : 0;
        }
        if (op === '||') {
          return truthy(runExpr(node[2])) || truthy(runExpr(node[3])) ? 1 : 0;
        }
        if (op === '~' || op === '!~') {
          var hit = regexOf(runExpr(node[3]), node[3])
            .test(toStr(runExpr(node[2])));
          return (op === '~' ? hit : !hit) ? 1 : 0;
        }
        var l = runExpr(node[2]), r = runExpr(node[3]);
        switch (op) {
          case 'cat': return toStr(l) + toStr(r);
          case '+': return toNum(l) + toNum(r);
          case '-': return toNum(l) - toNum(r);
          case '*': return toNum(l) * toNum(r);
          case '/':
            if (toNum(r) === 0) throw new Error('division by zero');
            return toNum(l) / toNum(r);
          case '%':
            if (toNum(r) === 0) throw new Error('division by zero');
            return toNum(l) % toNum(r);
          case '^': return Math.pow(toNum(l), toNum(r));
          default: {
            var cmp;
            if (isNumLike(l) && isNumLike(r)) cmp = toNum(l) - toNum(r);
            else {
              var ls = toStr(l), rs = toStr(r);
              cmp = ls < rs ? -1 : ls > rs ? 1 : 0;
            }
            return (op === '==' ? cmp === 0
              : op === '!=' ? cmp !== 0
              : op === '<' ? cmp < 0
              : op === '<=' ? cmp <= 0
              : op === '>' ? cmp > 0 : cmp >= 0) ? 1 : 0;
          }
        }
      }
    }
    throw new Error('bad awk expression');
  }
  function runRules(kind) {
    prog.rules.forEach(function (rule) {
      if (rule.kind === kind) runBlock(rule.body);
    });
  }
  try {
    runRules('begin');
  } catch (e) {
    if (!(e && e.awkExit)) throw e;
  }
  if (!env.exiting) {
    for (var ii = 0; ii < inputs.length && !env.exiting; ii++) {
      var input = inputs[ii];
      if (input.assign) {
        env.vars[input.assign[0]] = input.assign[1];
        continue;
      }
      env.vars.FILENAME = input.name;
      env.vars.FNR = 0;
      try { runRules('beginfile'); }
      catch (e) { if (!(e && e.awkExit)) throw e; }
      var records;
      if (env.vars.RS === '') {
        records = input.text.split(/\n[ \t]*\n+/)
          .map(function (r) { return r.replace(/\n/g, ' '); })
          .filter(function (r) { return r.trim() !== ''; });
      } else if (env.vars.RS && env.vars.RS !== '\n') {
        records = input.text.split(env.vars.RS.charAt(0));
        if (records.length && records[records.length - 1] === '') records.pop();
      } else records = linesOf(input.text);
      for (var ri = 0; ri < records.length; ri++) {
        env.vars.NR++;
        env.vars.FNR++;
        setRecord(records[ri]);
        try {
          for (var qi = 0; qi < prog.rules.length; qi++) {
            var rule = prog.rules[qi];
            if (rule.kind !== 'main') continue;
            var selected = true;
            if (rule.pattern2) {
              if (!rule.inRange) {
                selected = truthy(runExpr(rule.pattern));
                if (selected) rule.inRange = true;
              } else selected = true;
              if (selected && rule.inRange &&
                  truthy(runExpr(rule.pattern2))) rule.inRange = false;
            } else if (rule.pattern) selected = truthy(runExpr(rule.pattern));
            if (!selected) continue;
            if (rule.body) runBlock(rule.body);
            else emit(env.record + env.vars.ORS, null);
          }
        } catch (e) {
          if (e && e.awkNext) continue;
          if (e && e.awkExit) break;
          throw e;
        }
        if (env.exiting) break;
      }
      try { runRules('endfile'); }
      catch (e) { if (!(e && e.awkExit)) throw e; }
    }
  }
  try { runRules('end'); }
  catch (e) { if (!(e && e.awkExit)) throw e; }
  io.write(env.out);
  var code = env.exitCode == null ? 0 : env.exitCode;
  Object.keys(env.outFiles).forEach(function (file) {
    var entry = env.outFiles[file];
    if (!entWriteFile('awk', file, entry.text, sess, io, entry.append)) code = 1;
  });
  return code;
}
entReg('awk', function (args, sess, io) {
  var usage = 'Usage: awk [OPTION]... PROGRAM [FILE]...\n' +
    'Pattern scanning and processing language.\n' +
    '  -F ERE  field separator  -v VAR=VALUE  -f FILE  program file\n' +
    'Supports BEGIN/END/BEGINFILE/ENDFILE, pattern ranges, fields\n' +
    '$0..$NF, NR/FNR/NF/FS/OFS/ORS/RS, print/printf, if/while/do/for,\n' +
    'for (k in arr), arrays, user functions, length/substr/index/split/\n' +
    'sub/gsub/match/sprintf/toupper/tolower and arithmetic.';
  var fs = null, vars = [], progFiles = [], rest = [], i;
  for (i = 0; i < args.length; i++) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a === '-F') fs = String(args[++i] || '');
    else if (a.indexOf('-F') === 0) fs = a.slice(2);
    else if (a === '-v') vars.push(String(args[++i] || ''));
    else if (a.indexOf('-v') === 0) vars.push(a.slice(2));
    else if (a === '-f') progFiles.push(String(args[++i] || ''));
    else if (a.indexOf('-f') === 0) progFiles.push(a.slice(2));
    else if (a === '--') { rest.push.apply(rest, args.slice(i + 1)); break; }
    else if (a.charAt(0) === '-' && a !== '-' && !rest.length && !progFiles.length) {
      io.writeErr("awk: invalid option -- '" + a.charAt(1) + "'\n");
      return 2;
    } else rest.push(a);
  }
  var programText = '';
  if (progFiles.length) {
    for (i = 0; i < progFiles.length; i++) {
      var pf = entRead(progFiles[i], sess.cwd);
      if (pf == null) {
        io.writeErr('awk: ' + progFiles[i] + ': No such file or directory\n');
        return 2;
      }
      programText += dec(pf) + '\n';
    }
  } else {
    if (!rest.length) { io.writeErr('awk: no program\n'); return 2; }
    programText = rest.shift();
  }
  var prog;
  try { prog = entAwkParse(programText); }
  catch (e) { io.writeErr('awk: ' + e.message + '\n'); return 2; }
  var inputs = [], code = 0;
  var operands = rest.length ? rest : ['-'];
  operands.forEach(function (f) {
    var am = String(f).match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (am && f !== '-') { inputs.push({ assign: [am[1], am[2]] }); return; }
    if (f === '-') { inputs.push({ name: '-', text: io.stdin || '' }); return; }
    var st = entStat(f, sess.cwd);
    if (!st) {
      io.writeErr('awk: ' + f + ': No such file or directory\n');
      code = 2; return;
    }
    if (st.type === 'dir') {
      io.writeErr('awk: ' + f + ': Is a directory\n');
      code = 2; return;
    }
    if (!entCan(sess, st, 4)) { entDeny('awk', f, io); code = 2; return; }
    var data = entRead(f, sess.cwd);
    inputs.push({ name: f, text: dec(data) });
  });
  /* -F and -v apply before BEGIN: inject as a synthetic BEGIN rule */
  var prelude = [];
  if (fs != null) prelude.push(['expr', ['assign', '=',
    ['var', 'FS'], ['str', fs]]]);
  vars.forEach(function (v) {
    var m = v.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) {
      var val = m[2].replace(/\\n/g, '\n').replace(/\\t/g, '\t');
      prelude.push(['expr', ['assign', '=', ['var', m[1]], ['str', val]]]);
    }
  });
  if (prelude.length) prog.rules.unshift({ kind: 'begin', body: prelude });
  try {
    var rc = entAwkRun(prog, inputs, sess, io);
    return code || rc;
  } catch (e) {
    io.writeErr('awk: ' + (e && e.message ? e.message : e) + '\n');
    return 2;
  }
});

/* ---- find / xargs / diff / cmp ---- */
entReg('find', async function (args, sess, io) {
  var usage = 'Usage: find [PATH]... [EXPRESSION]\n' +
    'Search for files in a directory hierarchy.\n' +
    '  -name/-iname GLOB  -path/-ipath GLOB  -type f|d|l  -size [+-]N[cwbkMG]\n' +
    '  -mtime/-mmin [+-]N  -newer FILE  -empty  -perm [-/]MODE\n' +
    '  -user NAME  -group NAME  -maxdepth N  -mindepth N  -depth\n' +
    '  -print  -print0  -printf FORMAT  -ls  -delete  -prune  -quit\n' +
    '  -exec CMD {} ;  -exec CMD {} +   ! -not  -a -and  -o -or  ( )';
  if (args.indexOf('--help') >= 0) { io.write(usage + '\n'); return 0; }
  var paths = [], i = 0;
  while (i < args.length && args[i].charAt(0) !== '-' &&
         args[i] !== '!' && args[i] !== '(') paths.push(args[i++]);
  if (!paths.length) paths = ['.'];
  var maxDepth = null, minDepth = 0, depthFirst = false, follow = false;
  var exprToks = args.slice(i);
  /* hoist global options */
  var filtered = [];
  for (i = 0; i < exprToks.length; i++) {
    var t = exprToks[i];
    if (t === '-maxdepth') maxDepth = Number(exprToks[++i]);
    else if (t === '-mindepth') minDepth = Number(exprToks[++i]);
    else if (t === '-depth') depthFirst = true;
    else if (t === '-L') follow = true;
    else if (t === '-H' || t === '-P') follow = false;
    else filtered.push(t);
  }
  exprToks = filtered;
  var pos = 0, hasAction = false, quit = false, execPlus = [];
  function peek() { return exprToks[pos]; }
  function parseExpr() {
    var left = parseTerm();
    while (peek() === '-o' || peek() === '-or') {
      pos++;
      left = { op: 'or', l: left, r: parseTerm() };
    }
    return left;
  }
  function parseTerm() {
    var left = parseFactor();
    while (pos < exprToks.length && peek() !== ')' &&
           peek() !== '-o' && peek() !== '-or') {
      if (peek() === '-a' || peek() === '-and') pos++;
      left = { op: 'and', l: left, r: parseFactor() };
    }
    return left;
  }
  function parseFactor() {
    if (peek() === '!' || peek() === '-not') {
      pos++;
      return { op: 'not', e: parseFactor() };
    }
    if (peek() === '(') {
      pos++;
      var e = parseExpr();
      if (peek() !== ')') throw new Error("find: missing ')'");
      pos++;
      return e;
    }
    return parsePrimary();
  }
  function needArg(name) {
    if (pos >= exprToks.length) {
      throw new Error('find: missing argument to ' + name);
    }
    var value = exprToks[pos];
    pos += 1;
    return value;
  }
  function parsePrimary() {
    var name = exprToks[pos];
    if (name == null) throw new Error('find: incomplete expression');
    pos++;
    switch (name) {
      case '-name': case '-iname': case '-path': case '-ipath':
        return { pred: name, arg: needArg(name) };
      case '-type': case '-size': case '-mtime': case '-mmin':
      case '-newer': case '-perm': case '-user': case '-group':
      case '-printf':
        if (name === '-printf') hasAction = true;
        return { pred: name, arg: needArg(name) };
      case '-empty': case '-true': case '-false':
        return { pred: name };
      case '-print': case '-print0': case '-ls': case '-delete':
      case '-prune': case '-quit':
        hasAction = true;
        return { pred: name };
      case '-exec': case '-execdir': {
        hasAction = true;
        var cmd = [], terminator = null;
        while (pos < exprToks.length) {
          var tok = exprToks[pos++];
          if (tok === ';' || tok === '+') { terminator = tok; break; }
          cmd.push(tok);
        }
        if (!terminator) throw new Error('find: missing argument to -exec');
        if (!cmd.length) throw new Error('find: -exec needs a command');
        return { pred: name, cmd: cmd, plus: terminator === '+' };
      }
      default:
        throw new Error('find: unknown predicate: ' + name);
    }
  }
  var tree = null;
  try {
    if (exprToks.length) {
      tree = parseExpr();
      if (pos < exprToks.length) {
        throw new Error('find: unexpected: ' + exprToks[pos]);
      }
    }
  } catch (e) {
    io.writeErr(e.message + '\n');
    return 1;
  }
  var code = 0;
  function compareNum(spec, value) {
    var m = String(spec).match(/^([+-]?)(.*)$/);
    var n = Number(m[2]);
    if (m[1] === '+') return value > n;
    if (m[1] === '-') return value < n;
    return value === n;
  }
  async function runPred(node, e) {
    var lst = e.lstat, st = e.stat || lst;
    switch (node.pred) {
      case '-true': return true;
      case '-false': return false;
      case '-name': return entGlobRe(node.arg).test(baseName(e.path));
      case '-iname': return entGlobRe(node.arg, true).test(baseName(e.path));
      case '-path': return entGlobRe(node.arg).test(e.display);
      case '-ipath': return entGlobRe(node.arg, true).test(e.display);
      case '-type': {
        var map = { f: 'file', d: 'dir', l: 'link', b: 'dev', c: 'dev',
                    p: 'fifo', s: 'socket' };
        return lst.type === map[node.arg];
      }
      case '-size': {
        var m = String(node.arg).match(/^([+-]?)(\d+)([cwbkMG]?)$/);
        if (!m) return false;
        var unit = { '': 512, c: 1, w: 2, b: 512, k: 1024, M: 1048576,
                     G: 1073741824 }[m[3]];
        var blocks = Math.ceil(lst.size / unit);
        return compareNum(m[1] + m[2], blocks);
      }
      case '-mtime':
        return compareNum(node.arg,
          Math.floor((Date.now() - lst.mtime) / 86400000));
      case '-mmin':
        return compareNum(node.arg,
          Math.floor((Date.now() - lst.mtime) / 60000));
      case '-newer': {
        var ref = entStat(node.arg, sess.cwd);
        return !!ref && lst.mtime > ref.mtime;
      }
      case '-empty':
        return lst.type === 'dir'
          ? (entListNames(e.path) || []).length === 0
          : lst.size === 0;
      case '-perm': {
        var spec = node.arg, mode = lst.mode & 0o7777;
        if (spec.charAt(0) === '-') return (mode & parseInt(spec.slice(1), 8)) ===
          parseInt(spec.slice(1), 8);
        if (spec.charAt(0) === '/') return (mode & parseInt(spec.slice(1), 8)) !== 0;
        return mode === parseInt(spec, 8);
      }
      case '-user': {
        var u = entLookupUser(node.arg);
        return !!u && lst.uid === u.uid;
      }
      case '-group': {
        var g = entLookupGroup(node.arg);
        return !!g && lst.gid === g.gid;
      }
      case '-print': io.write(e.display + '\n'); return true;
      case '-print0': io.write(e.display + '\0'); return true;
      case '-printf': {
        var out = String(node.arg)
          .replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\0/g, '\0')
          .replace(/%([pfhsmyug%])/g, function (_m, ch) {
            switch (ch) {
              case 'p': return e.display;
              case 'f': return baseName(e.path);
              case 'h': return parentPath(e.display);
              case 's': return String(lst.size);
              case 'm': return (lst.mode & 0o7777).toString(8);
              case 'y': return lst.type.charAt(0);
              case 'u': return entUserName(lst.uid);
              case 'g': return entGroupName(lst.gid);
              default: return '%';
            }
          });
        io.write(out);
        return true;
      }
      case '-ls':
        io.write(entModeString(lst) + ' 1 ' + entUserName(lst.uid) + ' ' +
                 entGroupName(lst.gid) + ' ' + entPad(lst.size, 8) + ' ' +
                 entDateShort(lst.mtime) + ' ' + e.display +
                 (lst.type === 'link' ? ' -> ' + lst.target : '') + '\n');
        return true;
      case '-delete':
        if (lst.type === 'dir' && (entListNames(e.path) || []).length) {
          io.writeErr('find: ' + e.display + ': Directory not empty\n');
          code = 1;
          return false;
        }
        return entRemoveRaw(e.path);
      case '-prune': e.prune = true; return true;
      case '-quit': quit = true; return true;
      case '-exec': case '-execdir': {
        if (node.plus) {
          execPlus.push({ node: node, path: e.display });
          return true;
        }
        var argv = node.cmd.map(function (a) {
          return a.split('{}').join(e.display);
        });
        if (!node.cmd.some(function (a) { return a.indexOf('{}') >= 0; })) {
          argv.push(e.display);
        }
        var rc = await entRunArgv(argv, sess, io, '');
        if (rc === 127) code = 1;
        return rc === 0;
      }
      default: return false;
    }
  }
  async function runTree(node, e) {
    if (!node) return true;
    if (node.op === 'not') return !(await runTree(node.e, e));
    if (node.op === 'and') {
      return (await runTree(node.l, e)) && (await runTree(node.r, e));
    }
    if (node.op === 'or') {
      return (await runTree(node.l, e)) || (await runTree(node.r, e));
    }
    return runPred(node, e);
  }
  for (var pi = 0; pi < paths.length && !quit; pi++) {
    var start = paths[pi];
    if (!entLstat(start, sess.cwd)) {
      io.writeErr('find: ' + start + ': No such file or directory\n');
      code = 1;
      continue;
    }
    var entries = entWalk(start, sess, { followLinks: follow,
                                         maxDepth: maxDepth });
    if (depthFirst) entries = entries.slice().reverse();
    for (var ei = 0; ei < entries.length && !quit; ei++) {
      var e = entries[ei];
      if (e.depth < minDepth) continue;
      var result = await runTree(tree, e);
      if (result && !hasAction) io.write(e.display + '\n');
      if (e.prune && !depthFirst) {
        var prefix = e.path === '/' ? '/' : e.path + '/';
        entries = entries.filter(function (x) {
          return x === e || x.path.indexOf(prefix) !== 0;
        });
        ei = entries.indexOf(e);
      }
    }
  }
  if (execPlus.length) {
    var byNode = new Map();
    execPlus.forEach(function (item) {
      if (!byNode.has(item.node)) byNode.set(item.node, []);
      byNode.get(item.node).push(item.path);
    });
    for (var entry of byNode) {
      var node2 = entry[0], found = entry[1];
      var argv2 = [];
      node2.cmd.forEach(function (a) {
        if (a === '{}') argv2.push.apply(argv2, found);
        else argv2.push(a.split('{}').join(found.join(' ')));
      });
      var rc2 = await entRunArgv(argv2, sess, io, '');
      if (rc2 !== 0) code = 1;
    }
  }
  return code;
});
entReg('xargs', async function (args, sess, io) {
  var usage = 'Usage: xargs [OPTION]... [COMMAND [INITIAL-ARGS]...]\n' +
    'Build and run command lines from standard input (default echo).\n' +
    '  -n N  max args per run  -L N  max lines per run\n' +
    '  -I STR  replace STR in INITIAL-ARGS with each input line\n' +
    '  -0, --null  NUL-separated input  -d DELIM  input delimiter\n' +
    '  -r, --no-run-if-empty  -t, --verbose  -E EOF-STR  -s SIZE (ignored)';
  var opts = { n: null, L: null, I: null, zero: false, delim: null,
               noRun: false, verbose: false, eof: null };
  var cmd = [], i = 0;
  while (i < args.length) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a === '--') { cmd.push.apply(cmd, args.slice(i + 1)); break; }
    else if (a === '-0' || a === '--null') opts.zero = true;
    else if (a === '-r' || a === '--no-run-if-empty') opts.noRun = true;
    else if (a === '-t' || a === '--verbose') opts.verbose = true;
    else if (a === '-n') opts.n = Number(args[++i]);
    else if (a.indexOf('-n') === 0 && /^-n\d+$/.test(a)) opts.n = Number(a.slice(2));
    else if (a === '-L') opts.L = Number(args[++i]);
    else if (a.indexOf('-L') === 0 && /^-L\d+$/.test(a)) opts.L = Number(a.slice(2));
    else if (a === '-I') opts.I = String(args[++i]);
    else if (a.indexOf('-I') === 0) opts.I = a.slice(2);
    else if (a === '-i') opts.I = '{}';
    else if (a === '-d') opts.delim = String(args[++i]);
    else if (a.indexOf('-d') === 0) opts.delim = a.slice(2);
    else if (a === '-E') opts.eof = String(args[++i]);
    else if (a === '-s') i++;
    else if (a.charAt(0) === '-' && a !== '-') {
      io.writeErr("xargs: invalid option -- '" + a.charAt(1) + "'\n");
      return 1;
    } else { cmd.push.apply(cmd, args.slice(i)); break; }
    i++;
  }
  if (!cmd.length) cmd = ['echo'];
  var input = io.stdin || '';
  var invocations = [];
  if (opts.I != null) {
    var lines = input.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.forEach(function (line) {
      if (opts.eof != null && line === opts.eof) return;
      var replaced = cmd.map(function (a) {
        return a.split(opts.I).join(line);
      });
      if (!cmd.some(function (a) { return a.indexOf(opts.I) >= 0; })) {
        replaced.push(line);
      }
      invocations.push(replaced);
    });
  } else {
    var items;
    if (opts.zero) {
      items = input.split('\0').filter(function (x) { return x !== ''; });
    } else if (opts.delim != null) {
      var d = opts.delim === '\\n' ? '\n' : opts.delim === '\\t' ? '\t'
        : opts.delim === '\\0' ? '\0' : opts.delim;
      items = input.split(d).filter(function (x) { return x !== ''; });
    } else {
      items = [];
      var cur = '', quote = null, has = false, lineCount = 0;
      var perLine = [];
      for (var k = 0; k < input.length; k++) {
        var ch = input.charAt(k);
        if (quote) {
          if (ch === quote) quote = null;
          else cur += ch;
          has = true;
        } else if (ch === "'" || ch === '"') { quote = ch; has = true; }
        else if (ch === '\\' && k + 1 < input.length) { cur += input.charAt(++k); has = true; }
        else if (/\s/.test(ch)) {
          if (has) {
            if (opts.eof != null && cur === opts.eof) { cur = ''; has = false; break; }
            items.push(cur); perLine.push(lineCount);
            cur = ''; has = false;
          }
          if (ch === '\n') lineCount++;
        } else { cur += ch; has = true; }
      }
      if (has && !(opts.eof != null && cur === opts.eof)) {
        items.push(cur); perLine.push(lineCount);
      }
      if (opts.L) {
        var groups = [], current = [], startLine = null;
        items.forEach(function (item, idx) {
          if (startLine == null) startLine = perLine[idx];
          if (perLine[idx] - startLine >= opts.L && current.length) {
            groups.push(current); current = []; startLine = perLine[idx];
          }
          current.push(item);
        });
        if (current.length) groups.push(current);
        groups.forEach(function (g) { invocations.push(cmd.concat(g)); });
        items = null;
      }
    }
    if (items) {
      if (!items.length) {
        if (!opts.noRun) invocations.push(cmd.slice());
      } else if (opts.n) {
        for (var s = 0; s < items.length; s += opts.n) {
          invocations.push(cmd.concat(items.slice(s, s + opts.n)));
        }
      } else invocations.push(cmd.concat(items));
    }
  }
  if (!invocations.length && !opts.noRun && opts.I == null) {
    invocations.push(cmd.slice());
  }
  var code = 0;
  for (var vi = 0; vi < invocations.length; vi++) {
    var argv = invocations[vi];
    if (opts.verbose) io.writeErr(argv.map(entQuote).join(' ') + '\n');
    var rc = await entRunArgv(argv, sess, io, '');
    if (rc === 127) code = 127;
    else if (rc === 126) { if (code !== 127) code = 126; }
    else if (rc === 255) { if (code < 124) code = 124; }
    else if (rc !== 0 && code === 0) code = 123;
  }
  return code;
});
function entDiffOps(aLines, bLines, keyFn) {
  var n = aLines.length, m = bLines.length;
  var aKeys = aLines.map(keyFn), bKeys = bLines.map(keyFn);
  if (n * m > 4000000) {
    /* Fallback for huge inputs: common prefix/suffix only. */
    var pre = 0;
    while (pre < n && pre < m && aKeys[pre] === bKeys[pre]) pre++;
    var suf = 0;
    while (suf < n - pre && suf < m - pre &&
           aKeys[n - 1 - suf] === bKeys[m - 1 - suf]) suf++;
    var ops = [];
    for (var i = 0; i < pre; i++) ops.push({ t: ' ', a: i, b: i });
    for (i = pre; i < n - suf; i++) ops.push({ t: '-', a: i });
    for (i = pre; i < m - suf; i++) ops.push({ t: '+', b: i });
    for (i = 0; i < suf; i++) ops.push({ t: ' ', a: n - suf + i, b: m - suf + i });
    return ops;
  }
  var dp = [];
  for (var x = 0; x <= n; x++) dp.push(new Uint32Array(m + 1));
  for (x = n - 1; x >= 0; x--) {
    for (var y = m - 1; y >= 0; y--) {
      dp[x][y] = aKeys[x] === bKeys[y] ? dp[x + 1][y + 1] + 1
                                       : Math.max(dp[x + 1][y], dp[x][y + 1]);
    }
  }
  var ops2 = [], ai = 0, bi = 0;
  while (ai < n && bi < m) {
    if (aKeys[ai] === bKeys[bi]) { ops2.push({ t: ' ', a: ai, b: bi }); ai++; bi++; }
    else if (dp[ai + 1][bi] >= dp[ai][bi + 1]) { ops2.push({ t: '-', a: ai }); ai++; }
    else { ops2.push({ t: '+', b: bi }); bi++; }
  }
  while (ai < n) ops2.push({ t: '-', a: ai++ });
  while (bi < m) ops2.push({ t: '+', b: bi++ });
  return ops2;
}
function entUnifiedDiff(nameA, textA, nameB, textB, context, keyFn) {
  var aLines = linesOf(textA), bLines = linesOf(textB);
  var ops = entDiffOps(aLines, bLines, keyFn);
  if (ops.every(function (o) { return o.t === ' '; })) return '';
  var out = '--- ' + nameA + '\n+++ ' + nameB + '\n';
  var idx = 0;
  while (idx < ops.length) {
    while (idx < ops.length && ops[idx].t === ' ') idx++;
    if (idx >= ops.length) break;
    var start = Math.max(0, idx - context);
    var end = idx;
    var lastChange = idx;
    while (end < ops.length) {
      if (ops[end].t !== ' ') lastChange = end;
      if (end - lastChange > context * 2 && ops[end].t === ' ') break;
      end++;
    }
    end = Math.min(ops.length, lastChange + context + 1);
    var hunk = ops.slice(start, end);
    var aStart = null, bStart = null, aCount = 0, bCount = 0;
    hunk.forEach(function (o) {
      if (o.t !== '+') { if (aStart == null) aStart = o.a + 1; aCount++; }
      if (o.t !== '-') { if (bStart == null) bStart = o.b + 1; bCount++; }
    });
    if (aStart == null) aStart = 0;
    if (bStart == null) bStart = 0;
    out += '@@ -' + aStart + (aCount === 1 ? '' : ',' + aCount) +
           ' +' + bStart + (bCount === 1 ? '' : ',' + bCount) + ' @@\n';
    hunk.forEach(function (o) {
      out += o.t + (o.t === '+' ? bLines[o.b] : aLines[o.a]) + '\n';
    });
    idx = end;
  }
  return out;
}
entReg('diff', function (args, sess, io) {
  var usage = 'Usage: diff [OPTION]... FILES\n' +
    'Compare files line by line. Exit 0 same, 1 different, 2 trouble.\n' +
    '  -u, --unified[=N]  -U N  context lines  -q, --brief  -s, --report-identical\n' +
    '  -r, --recursive  compare directories  -i, --ignore-case\n' +
    '  -w, --ignore-all-space  -b, --ignore-space-change\n' +
    '  -B, --ignore-blank-lines  -L LABEL  --label=LABEL';
  var p = entArgs('diff', args, io, usage, {
    bool: 'uqsr iw bB'.replace(/ /g, ''), val: 'UL',
    long: { unified: '=unified', brief: 'q', 'report-identical': 's',
            recursive: 'r', 'ignore-case': 'i', 'ignore-all-space': 'w',
            'ignore-space-change': 'b', 'ignore-blank-lines': 'B',
            label: 'L' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (p.pos.length !== 2) {
    io.writeErr('diff: missing operand\n');
    return 2;
  }
  var context = p.opts.U ? Number(entOptVal(p.opts, 'U'))
    : p.opts.unified != null && p.opts.unified !== '' &&
      !isNaN(Number(p.opts.unified)) ? Number(p.opts.unified) : 3;
  var unified = !!p.opts.u || p.opts.U || p.opts.unified != null;
  var labels = p.opts.L || [];
  function keyFn(line) {
    var k = line;
    if (p.opts.i) k = k.toLowerCase();
    if (p.opts.w) k = k.replace(/\s+/g, '');
    else if (p.opts.b) k = k.replace(/\s+/g, ' ').trim();
    return k;
  }
  function readSide(f) {
    if (f === '-') return { text: io.stdin || '', stat: null };
    var st = entStat(f, sess.cwd);
    if (!st) return null;
    if (st.type === 'dir') return { dir: true, stat: st };
    var data = entRead(f, sess.cwd);
    return data == null ? null : { text: dec(data), stat: st, bytes: data };
  }
  function compareFiles(nameA, a, nameB, b) {
    var textA = a.text, textB = b.text;
    if (p.opts.B) {
      textA = linesOf(textA).filter(function (l) { return l.trim() !== ''; }).join('\n');
      textB = linesOf(textB).filter(function (l) { return l.trim() !== ''; }).join('\n');
    }
    var same = linesOf(textA).map(keyFn).join('\n') ===
               linesOf(textB).map(keyFn).join('\n');
    if (same) {
      if (p.opts.s) io.write('Files ' + nameA + ' and ' + nameB + ' are identical\n');
      return 0;
    }
    if (p.opts.q) {
      io.write('Files ' + nameA + ' and ' + nameB + ' differ\n');
      return 1;
    }
    var labelA = labels[0] || nameA, labelB = labels[1] || nameB;
    if (unified) {
      io.write(entUnifiedDiff(labelA, textA, labelB, textB, context, keyFn));
    } else {
      var aLines = linesOf(textA), bLines = linesOf(textB);
      var ops = entDiffOps(aLines, bLines, keyFn);
      var i = 0;
      while (i < ops.length) {
        if (ops[i].t === ' ') { i++; continue; }
        var dels = [], adds = [];
        var aPos = null, bPos = null;
        while (i < ops.length && ops[i].t !== ' ') {
          if (ops[i].t === '-') { dels.push(ops[i].a); if (aPos == null) aPos = ops[i].a; }
          else { adds.push(ops[i].b); if (bPos == null) bPos = ops[i].b; }
          i++;
        }
        var aRange = dels.length
          ? (dels[0] + 1) + (dels.length > 1 ? ',' + (dels[dels.length - 1] + 1) : '')
          : String(aPos == null ? (adds.length ? adds[0] : 0) : aPos);
        var bRange = adds.length
          ? (adds[0] + 1) + (adds.length > 1 ? ',' + (adds[adds.length - 1] + 1) : '')
          : String(bPos == null ? (dels.length ? dels[0] : 0) : bPos);
        io.write(aRange + (dels.length && adds.length ? 'c'
          : dels.length ? 'd' : 'a') + bRange + '\n');
        dels.forEach(function (d) { io.write('< ' + aLines[d] + '\n'); });
        if (dels.length && adds.length) io.write('---\n');
        adds.forEach(function (d) { io.write('> ' + bLines[d] + '\n'); });
      }
    }
    return 1;
  }
  var a = readSide(p.pos[0]), b = readSide(p.pos[1]);
  if (!a) { io.writeErr('diff: ' + p.pos[0] + ': No such file or directory\n'); return 2; }
  if (!b) { io.writeErr('diff: ' + p.pos[1] + ': No such file or directory\n'); return 2; }
  if (a.dir || b.dir) {
    if (!p.opts.r && !(a.dir && b.dir)) {
      io.writeErr('diff: ' + (a.dir ? p.pos[0] : p.pos[1]) + ': Is a directory\n');
      return 2;
    }
    var mapA = {}, mapB = {};
    entWalk(p.pos[0], sess, {}).forEach(function (e) {
      if (e.depth) mapA[e.display.slice(p.pos[0].replace(/\/$/, '').length)] = e;
    });
    entWalk(p.pos[1], sess, {}).forEach(function (e) {
      if (e.depth) mapB[e.display.slice(p.pos[1].replace(/\/$/, '').length)] = e;
    });
    var code = 0;
    var keys = Object.keys(mapA).concat(Object.keys(mapB))
      .filter(function (k, idx, arr) { return arr.indexOf(k) === idx; }).sort();
    keys.forEach(function (k) {
      var ea = mapA[k], eb = mapB[k];
      if (ea && !eb) {
        io.write('Only in ' + p.pos[0] + ': ' + k.replace(/^\//, '') + '\n');
        code = 1; return;
      }
      if (!ea && eb) {
        io.write('Only in ' + p.pos[1] + ': ' + k.replace(/^\//, '') + '\n');
        code = 1; return;
      }
      if (ea.stat && eb.stat && ea.stat.type === 'file' && eb.stat.type === 'file') {
        var rc = compareFiles(ea.display,
          { text: dec(entRead(ea.path) || new Uint8Array(0)) },
          eb.display,
          { text: dec(entRead(eb.path) || new Uint8Array(0)) });
        if (rc) code = rc;
      }
    });
    return code;
  }
  return compareFiles(p.pos[0], a, p.pos[1], b);
});
entReg('cmp', function (args, sess, io) {
  var usage = 'Usage: cmp [OPTION]... FILE1 [FILE2 [SKIP1 [SKIP2]]]\n' +
    'Compare two files byte by byte. Exit 0 same, 1 differ, 2 trouble.\n' +
    '  -l, --verbose  list differing bytes  -s, --quiet, --silent\n' +
    '  -n LIMIT, --bytes=LIMIT  compare at most LIMIT bytes';
  var p = entArgs('cmp', args, io, usage, {
    bool: 'ls', val: 'n',
    long: { verbose: 'l', quiet: 's', silent: 's', bytes: 'n' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) { io.writeErr('cmp: missing operand\n'); return 2; }
  function readBytes(f) {
    if (f === '-') return enc(io.stdin || '');
    var st = entStat(f, sess.cwd);
    if (!st || st.type === 'dir') return null;
    return entRead(f, sess.cwd);
  }
  var nameA = p.pos[0], nameB = p.pos[1] || '-';
  var a = readBytes(nameA), b = readBytes(nameB);
  if (a == null) { io.writeErr('cmp: ' + nameA + ': No such file or directory\n'); return 2; }
  if (b == null) { io.writeErr('cmp: ' + nameB + ': No such file or directory\n'); return 2; }
  var skipA = entParseSize(p.pos[2]) || 0;
  var skipB = entParseSize(p.pos[3]) || 0;
  a = a.slice(skipA); b = b.slice(skipB);
  var limit = p.opts.n ? entParseSize(entOptVal(p.opts, 'n')) : Infinity;
  var len = Math.min(a.length, b.length, limit);
  var diffs = [];
  for (var i = 0; i < len; i++) if (a[i] !== b[i]) diffs.push(i);
  var eofDiff = a.length !== b.length && len < Math.max(a.length, b.length) &&
    diffs.length === 0;
  if (!diffs.length && !eofDiff) return 0;
  if (p.opts.s) return 1;
  if (p.opts.l) {
    diffs.forEach(function (idx) {
      io.write(entPad(idx + 1, 7) + ' ' +
               a[idx].toString(8).padStart(3, '0') + ' ' +
               b[idx].toString(8).padStart(3, '0') + '\n');
    });
    if (eofDiff) {
      io.writeErr('cmp: EOF on ' + (a.length < b.length ? nameA : nameB) +
                  ' after byte ' + len + '\n');
    }
  } else if (diffs.length) {
    var idx = diffs[0];
    var line = 1;
    for (var k = 0; k < idx; k++) if (a[k] === 10) line++;
    io.write(nameA + ' ' + nameB + ' differ: byte ' + (idx + 1) +
             ', line ' + line + '\n');
  } else {
    io.writeErr('cmp: EOF on ' + (a.length < b.length ? nameA : nameB) +
                ' after byte ' + len + '\n');
  }
  return 1;
});

/* ---- archives and encoding ---- */
var ENT_CRC_TABLE = null;
function entCrc32(bytes) {
  if (!ENT_CRC_TABLE) {
    ENT_CRC_TABLE = [];
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      ENT_CRC_TABLE.push(c >>> 0);
    }
  }
  var crc = 0xffffffff;
  for (var i = 0; i < bytes.length; i++) {
    crc = ENT_CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function entTarHeader(name, mode, uid, gid, size, mtime, type, linkname,
                      uname, gname) {
  var header = new Uint8Array(512);
  function put(off, len, str) {
    var bytes = enc(String(str));
    header.set(bytes.slice(0, len), off);
  }
  function octal(off, len, value) {
    var s = Math.floor(value).toString(8).padStart(len - 1, '0');
    put(off, len - 1, s.slice(-(len - 1)));
    header[off + len - 1] = 0;
  }
  var prefix = '';
  if (name.length > 100) {
    var split = name.lastIndexOf('/', name.length - 1);
    while (split > 0 && (name.length - split - 1 > 100 || split > 155)) {
      split = name.lastIndexOf('/', split - 1);
    }
    if (split > 0) { prefix = name.slice(0, split); name = name.slice(split + 1); }
  }
  put(0, 100, name);
  octal(100, 8, mode & 0o7777);
  octal(108, 8, uid);
  octal(116, 8, gid);
  octal(124, 12, size);
  octal(136, 12, Math.floor(mtime / 1000));
  for (var i = 148; i < 156; i++) header[i] = 32;
  header[156] = type.charCodeAt(0);
  if (linkname) put(157, 100, linkname);
  put(257, 6, 'ustar\0');
  put(263, 2, '00');
  put(265, 32, uname || '');
  put(297, 32, gname || '');
  octal(329, 8, 0);
  octal(337, 8, 0);
  if (prefix) put(345, 155, prefix);
  var sum = 0;
  for (i = 0; i < 512; i++) sum += header[i];
  put(148, 6, sum.toString(8).padStart(6, '0'));
  header[154] = 0;
  header[155] = 32;
  return header;
}
function entTarParse(bytes) {
  var entries = [], off = 0;
  function str(o, len) {
    var slice = bytes.slice(o, o + len);
    var end = slice.indexOf(0);
    return dec(end >= 0 ? slice.slice(0, end) : slice);
  }
  function num(o, len) {
    var s = str(o, len).trim();
    return s ? parseInt(s, 8) : 0;
  }
  while (off + 512 <= bytes.length) {
    var block = bytes.slice(off, off + 512);
    if (block.every(function (b) { return b === 0; })) break;
    var name = str(off, 100);
    var prefix = str(off + 345, 155);
    if (prefix) name = prefix + '/' + name;
    var size = num(off + 124, 12);
    var type = String.fromCharCode(bytes[off + 156] || 48);
    entries.push({ name: name, mode: num(off + 100, 8),
                   uid: num(off + 108, 8), gid: num(off + 116, 8),
                   size: size, mtime: num(off + 136, 12) * 1000,
                   type: type, linkname: str(off + 157, 100),
                   data: bytes.slice(off + 512, off + 512 + size) });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}
function entSafeArchivePath(name) {
  var clean = String(name).replace(/^\.\//, '').replace(/^\//, '');
  var parts = clean.split('/').filter(function (p) { return p && p !== '.'; });
  if (parts.indexOf('..') >= 0) return null;
  return parts.join('/');
}
entReg('tar', async function (args, sess, io) {
  var usage = 'Usage: tar [OPTION]... [FILE]...\n' +
    'Archive utility (ustar). One of -c create, -t list, -x extract.\n' +
    '  -f ARCHIVE  archive file (- for stdin/stdout)  -v verbose\n' +
    '  -z, --gzip  filter through gzip  -C DIR  change directory\n' +
    '  -p, --preserve-permissions  --exclude=GLOB';
  var mode = null, archive = null, verbose = false, gzip = false;
  var chdir = null, preserve = false, excludes = [], files = [];
  var i = 0;
  /* old-style first argument: tar cf archive files */
  if (args.length && /^[a-zA-Z]+$/.test(args[0]) &&
      /[ctx]/.test(args[0]) && args[0].charAt(0) !== '-') {
    var cluster = args[0];
    i = 1;
    for (var ci = 0; ci < cluster.length; ci++) {
      var cc = cluster.charAt(ci);
      if (cc === 'c' || cc === 't' || cc === 'x') mode = cc;
      else if (cc === 'v') verbose = true;
      else if (cc === 'z') gzip = true;
      else if (cc === 'p') preserve = true;
      else if (cc === 'f') archive = args[i++];
      else if (cc === 'C') chdir = args[i++];
    }
  }
  for (; i < args.length; i++) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a === '--create') mode = 'c';
    else if (a === '--list') mode = 't';
    else if (a === '--extract' || a === '--get') mode = 'x';
    else if (a === '--gzip' || a === '--gunzip') gzip = true;
    else if (a === '--verbose') verbose = true;
    else if (a === '--preserve-permissions') preserve = true;
    else if (a.indexOf('--file=') === 0) archive = a.slice(7);
    else if (a.indexOf('--directory=') === 0) chdir = a.slice(12);
    else if (a.indexOf('--exclude=') === 0) excludes.push(a.slice(10));
    else if (a === '--') files.push.apply(files, args.slice(i + 1)), i = args.length;
    else if (/^-[a-zA-Z]+$/.test(a)) {
      for (var j = 1; j < a.length; j++) {
        var c = a.charAt(j);
        if (c === 'c' || c === 't' || c === 'x') mode = c;
        else if (c === 'v') verbose = true;
        else if (c === 'z') gzip = true;
        else if (c === 'p') preserve = true;
        else if (c === 'f') {
          archive = j + 1 < a.length ? a.slice(j + 1) : args[++i];
          break;
        } else if (c === 'C') {
          chdir = j + 1 < a.length ? a.slice(j + 1) : args[++i];
          break;
        } else {
          io.writeErr("tar: invalid option -- '" + c + "'\n");
          return 2;
        }
      }
    } else files.push(a);
  }
  if (!mode) {
    io.writeErr('tar: You must specify one of the -ctx options\n');
    return 2;
  }
  var baseCwd = chdir ? normPath(chdir, sess.cwd) : sess.cwd;
  if (mode === 'c') {
    if (!files.length) { io.writeErr('tar: Cowardly refusing to create an empty archive\n'); return 2; }
    var chunks = [], code = 0;
    files.forEach(function (f) {
      var display = f.replace(/^\.\//, '');
      var abs = normPath(f, baseCwd);
      if (!entLstat(abs)) {
        io.writeErr('tar: ' + f + ': No such file or directory\n');
        code = 2; return;
      }
      entWalk(display, { cwd: baseCwd }, {}).forEach(function (e) {
        var name = e.display.replace(/^\//, '');
        if (!name) return;
        if (excludes.some(function (g) { return entGlobRe(g).test(baseName(e.path)); })) return;
        var lst = e.lstat;
        if (lst.type === 'dir') {
          chunks.push(entTarHeader(name.replace(/\/?$/, '/'), lst.mode,
            lst.uid, lst.gid, 0, lst.mtime, '5', '',
            entUserName(lst.uid), entGroupName(lst.gid)));
        } else if (lst.type === 'link') {
          chunks.push(entTarHeader(name, lst.mode, lst.uid, lst.gid, 0,
            lst.mtime, '2', lst.target,
            entUserName(lst.uid), entGroupName(lst.gid)));
        } else if (lst.type === 'file') {
          if (!entCan(sess, lst, 4)) { entDeny('tar', e.display, io); code = 2; return; }
          var data = entRead(e.path) || new Uint8Array(0);
          chunks.push(entTarHeader(name, lst.mode, lst.uid, lst.gid,
            data.length, lst.mtime, '0', '',
            entUserName(lst.uid), entGroupName(lst.gid)));
          chunks.push(data);
          var pad = (512 - data.length % 512) % 512;
          if (pad) chunks.push(new Uint8Array(pad));
        }
        if (verbose) io.writeErr(name + '\n');
      });
    });
    chunks.push(new Uint8Array(1024));
    var bytes = entConcatBytes(chunks);
    if (gzip || (archive && /\.t?gz$/.test(archive))) {
      try { bytes = await entCompress(bytes, 'gzip'); }
      catch (e) { io.writeErr('tar: ' + e.message + '\n'); return 2; }
    }
    if (!archive || archive === '-') {
      io.write(entBytesToLatin1(bytes));
    } else if (!entWriteFile('tar', archive, bytes, sess, io)) return 2;
    return code;
  }
  var data;
  if (!archive || archive === '-') data = enc(io.stdin || '');
  else {
    data = entRead(archive, sess.cwd);
    if (data == null) {
      io.writeErr('tar: ' + archive + ': No such file or directory\n');
      return 2;
    }
  }
  if (gzip || (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b)) {
    try { data = await entDecompress(data, 'gzip'); }
    catch (e) {
      io.writeErr('tar: ' + (archive || '-') + ': not in gzip format\n');
      return 2;
    }
  }
  var entries;
  try { entries = entTarParse(data); }
  catch (e) { io.writeErr('tar: malformed archive\n'); return 2; }
  if (!entries.length && data.length) {
    io.writeErr('tar: This does not look like a tar archive\n');
    return 2;
  }
  var wanted = files.length ? files : null;
  var rc = 0;
  for (var ei = 0; ei < entries.length; ei++) {
    var entry = entries[ei];
    if (wanted && !wanted.some(function (w) {
      return entry.name === w || entry.name.indexOf(w.replace(/\/?$/, '/')) === 0;
    })) continue;
    if (mode === 't') {
      if (verbose) {
        var typeChar = entry.type === '5' ? 'd' : entry.type === '2' ? 'l' : '-';
        io.write(entModeString({ type: entry.type === '5' ? 'dir'
            : entry.type === '2' ? 'link' : 'file', mode: entry.mode }) +
          ' ' + entUserName(entry.uid) + '/' + entGroupName(entry.gid) + ' ' +
          entPad(entry.size, 8) + ' ' +
          new Date(entry.mtime).toISOString().slice(0, 16).replace('T', ' ') +
          ' ' + entry.name +
          (entry.type === '2' ? ' -> ' + entry.linkname : '') + '\n');
      } else io.write(entry.name + '\n');
      continue;
    }
    var rel = entSafeArchivePath(entry.name);
    if (rel == null) {
      io.writeErr('tar: ' + entry.name + ': Member name contains ..; skipping\n');
      rc = 2; continue;
    }
    if (!rel) continue;
    var dest = normPath(rel, baseCwd);
    var parent = parentPath(dest);
    var cur = '';
    parent.split('/').filter(Boolean).forEach(function (seg) {
      cur += '/' + seg;
      if (!entLstat(cur)) vfsMkdir(cur, '/');
    });
    if (entry.type === '5') {
      if (!entLstat(dest)) vfsMkdir(dest, '/');
    } else if (entry.type === '2') {
      if (entLstat(dest)) entRemoveRaw(dest);
      var ln = node('link', entry.linkname, 0o777);
      ln.mtime = entry.mtime;
      vfs.set(dest, ln);
    } else if (entry.type === '0' || entry.type === '' || entry.type === '\0') {
      if (!entWriteFile('tar', dest, entry.data, sess, io)) { rc = 2; continue; }
      var n = entRawNode(dest);
      if (n) {
        n.mode = preserve || entSessUid(sess) === 0 ? entry.mode
          : entry.mode & ~(sess.umask == null ? 0o022 : sess.umask);
        n.mtime = entry.mtime;
        if (entSessUid(sess) === 0) { n.uid = entry.uid; n.gid = entry.gid; }
      }
    } else continue;
    if (verbose) io.write(entry.name + '\n');
  }
  if (typeof scheduleRootSave === 'function') scheduleRootSave();
  return rc;
});
function entGzipImpl(prog, args, sess, io, forceDecompress) {
  return (async function () {
    var usage = 'Usage: ' + prog + ' [OPTION]... [FILE]...\n' +
      (forceDecompress ? 'Decompress FILEs (default: remove .gz suffix).\n'
                       : 'Compress FILEs (default: add .gz suffix).\n') +
      '  -c, --stdout  write to stdout, keep original\n' +
      '  -d, --decompress  -k, --keep  -f, --force  -v, --verbose\n' +
      '  -l, --list  -t, --test  -r, --recursive  -1..-9 (accepted)\n' +
      'With no FILE, or -, read stdin and write stdout.';
    var p = entArgs(prog, args, io, usage, {
      bool: 'cdkfv ltr123456789'.replace(/ /g, ''),
      long: { stdout: 'c', decompress: 'd', keep: 'k', force: 'f',
              verbose: 'v', list: 'l', test: 't', recursive: 'r' }
    });
    if (p.help) return 0;
    if (p.err) return p.err;
    var decompress = forceDecompress || !!p.opts.d;
    var files = p.pos.slice();
    if (p.opts.r && files.length) {
      var expanded = [];
      files.forEach(function (f) {
        var st = entStat(f, sess.cwd);
        if (st && st.type === 'dir') {
          entWalk(f, sess, {}).forEach(function (e) {
            if (e.stat && e.stat.type === 'file' && e.lstat.type !== 'link') {
              if (!decompress || /\.gz$/.test(e.display)) expanded.push(e.display);
            }
          });
        } else expanded.push(f);
      });
      files = expanded;
    }
    if (!files.length) files = ['-'];
    var code = 0;
    for (var i = 0; i < files.length; i++) {
      var f = files[i], data, st = null;
      if (f === '-') data = enc(io.stdin || '');
      else {
        st = entStat(f, sess.cwd);
        if (!st) {
          io.writeErr(prog + ': ' + f + ': No such file or directory\n');
          code = 1; continue;
        }
        if (st.type === 'dir') {
          io.writeErr(prog + ': ' + f + ': Is a directory -- ignored\n');
          code = 1; continue;
        }
        if (!entCan(sess, st, 4)) { entDeny(prog, f, io); code = 1; continue; }
        data = entRead(f, sess.cwd);
      }
      if (p.opts.l && decompress) {
        if (data.length < 18 || data[0] !== 0x1f || data[1] !== 0x8b) {
          io.writeErr(prog + ': ' + f + ': not in gzip format\n');
          code = 1; continue;
        }
        var isize = data[data.length - 4] | data[data.length - 3] << 8 |
                    data[data.length - 2] << 16 | data[data.length - 1] << 24;
        isize = isize >>> 0;
        var ratio = isize ? (100 - data.length / isize * 100).toFixed(1) : '0.0';
        io.write('compressed uncompressed  ratio uncompressed_name\n' +
                 entPad(data.length, 10) + ' ' + entPad(isize, 12) + '  ' +
                 ratio + '% ' + f.replace(/\.gz$/, '') + '\n');
        continue;
      }
      var outBytes;
      try {
        if (decompress || p.opts.t) {
          if (data.length < 2 || data[0] !== 0x1f || data[1] !== 0x8b) {
            io.writeErr(prog + ': ' + f + ': not in gzip format\n');
            code = 1; continue;
          }
          outBytes = await entDecompress(data, 'gzip');
        } else outBytes = await entCompress(data, 'gzip');
      } catch (e) {
        io.writeErr(prog + ': ' + f + ': ' + e.message + '\n');
        code = 1; continue;
      }
      if (p.opts.t) continue;
      if (f === '-' || p.opts.c) {
        io.write(entBytesToLatin1(outBytes));
        continue;
      }
      var dest;
      if (decompress) {
        if (/\.tgz$/i.test(f)) dest = f.slice(0, -4) + '.tar';
        else if (/\.gz$/i.test(f)) dest = f.slice(0, -3);
        else if (/-gz$/i.test(f)) dest = f.slice(0, -3);
        else if (/\.z$/i.test(f)) dest = f.slice(0, -2);
        else {
          io.writeErr(prog + ': ' + f + ': unknown suffix -- ignored\n');
          code = 1; continue;
        }
      } else {
        if (/\.gz$/i.test(f) && !p.opts.f) {
          io.writeErr(prog + ': ' + f + ': already has .gz suffix -- unchanged\n');
          code = 1; continue;
        }
        dest = f + '.gz';
      }
      if (entLstat(dest, sess.cwd) && !p.opts.f) {
        io.writeErr(prog + ': ' + dest + ': already exists; not overwritten\n');
        code = 1; continue;
      }
      if (!entWriteFile(prog, dest, outBytes, sess, io)) { code = 1; continue; }
      var n = entRawNode(normPath(dest, sess.cwd));
      if (n && st) { n.mode = st.mode; n.mtime = st.mtime; }
      if (p.opts.v) {
        io.writeErr(f + ':\t' +
          (data.length ? (100 - outBytes.length / data.length * 100).toFixed(1) : '0.0') +
          '% -- ' + (p.opts.k ? 'kept' : 'replaced with ' + dest) + '\n');
      }
      if (!p.opts.k) entRemoveRaw(normPath(f, sess.cwd));
    }
    return code;
  })();
}
entReg('gzip', function (a, s, io) { return entGzipImpl('gzip', a, s, io, false); });
entReg('gunzip', function (a, s, io) { return entGzipImpl('gunzip', a, s, io, true); });
entReg('zcat', function (a, s, io) {
  return entGzipImpl('zcat', ['-dc'].concat(a), s, io, true);
});
function entDosTime(ms) {
  var d = new Date(ms || Date.now());
  var year = Math.max(1980, d.getFullYear());
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) |
                 Math.floor(d.getSeconds() / 2),
           date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}
entReg('zip', async function (args, sess, io) {
  var usage = 'Usage: zip [OPTION]... ARCHIVE FILE...\n' +
    'Package and compress files (deflate, or store with -0).\n' +
    '  -r  recurse into directories  -j  junk paths  -q  quiet\n' +
    '  -0  store only  -1..-9  level (accepted)  -x GLOB  exclude\n' +
    '  -v  verbose  -f  freshen (accepted as update)';
  var recursive = false, junk = false, quiet = false, storeOnly = false;
  var excludes = [], plain = [];
  for (var i = 0; i < args.length; i++) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a === '-x') excludes.push(String(args[++i]));
    else if (/^-[a-zA-Z0-9]+$/.test(a)) {
      for (var j = 1; j < a.length; j++) {
        var c = a.charAt(j);
        if (c === 'r') recursive = true;
        else if (c === 'j') junk = true;
        else if (c === 'q') quiet = true;
        else if (c === '0') storeOnly = true;
        else if (/[1-9vf]/.test(c)) { /* accepted */ }
        else { io.writeErr("zip: invalid option -- '" + c + "'\n"); return 1; }
      }
    } else plain.push(a);
  }
  if (plain.length < 2) {
    io.writeErr('zip: missing archive or file operand\n');
    return 1;
  }
  var archive = plain.shift();
  if (!/\.[a-zA-Z0-9]+$/.test(archive) && !entLstat(archive, sess.cwd)) {
    archive += '.zip';
  }
  var entries = [], code = 0;
  plain.forEach(function (f) {
    var lst = entLstat(f, sess.cwd);
    if (!lst) {
      io.writeErr('zip warning: name not matched: ' + f + '\n');
      code = 1; return;
    }
    var walk = lst.type === 'dir' && recursive
      ? entWalk(f, sess, {}) : [{ display: f, path: lst.path, lstat: lst,
                                  stat: entStat(lst.path) }];
    walk.forEach(function (e) {
      var name = junk ? baseName(e.path) : e.display.replace(/^\.\//, '').replace(/^\//, '');
      if (excludes.some(function (g) { return entGlobRe(g).test(name); })) return;
      if (e.lstat.type === 'dir') {
        entries.push({ name: name.replace(/\/?$/, '/'), data: new Uint8Array(0),
                       mode: e.lstat.mode, mtime: e.lstat.mtime, dir: true });
      } else if (e.lstat.type === 'link') {
        entries.push({ name: name, data: enc(e.lstat.target),
                       mode: 0o120777, mtime: e.lstat.mtime, link: true });
      } else if (e.lstat.type === 'file') {
        if (!entCan(sess, e.lstat, 4)) { entDeny('zip', e.display, io); code = 1; return; }
        entries.push({ name: name, data: entRead(e.path) || new Uint8Array(0),
                       mode: e.lstat.mode, mtime: e.lstat.mtime });
      }
    });
  });
  if (!entries.length) {
    io.writeErr('zip error: Nothing to do\n');
    return 1;
  }
  var chunks = [], central = [], offset = 0;
  for (var ei = 0; ei < entries.length; ei++) {
    var entry = entries[ei];
    var method = 0, payload = entry.data;
    if (!storeOnly && !entry.dir && entry.data.length > 0) {
      try {
        var deflated = await entCompress(entry.data, 'deflate-raw');
        if (deflated.length < entry.data.length) {
          method = 8; payload = deflated;
        }
      } catch (e) { /* store fallback */ }
    }
    var crc = entCrc32(entry.data);
    var nameBytes = enc(entry.name);
    var dt = entDosTime(entry.mtime);
    var local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, method, true);
    local.setUint16(10, dt.time, true);
    local.setUint16(12, dt.date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, payload.length, true);
    local.setUint32(22, entry.data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, payload);
    var cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 0x0314, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, method, true);
    cen.setUint16(12, dt.time, true);
    cen.setUint16(14, dt.date, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, payload.length, true);
    cen.setUint32(24, entry.data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(38, ((entry.dir ? 0o040000 | entry.mode
                       : entry.link ? entry.mode
                       : 0o100000 | entry.mode) << 16) >>> 0, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + payload.length;
    if (!quiet) {
      io.write('  adding: ' + entry.name +
               (method === 8 ? ' (deflated)' : ' (stored)') + '\n');
    }
  }
  var centralBytes = entConcatBytes(central);
  var end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralBytes.length, true);
  end.setUint32(16, offset, true);
  var bytes = entConcatBytes(chunks.concat([centralBytes,
                                            new Uint8Array(end.buffer)]));
  if (archive === '-') io.write(entBytesToLatin1(bytes));
  else if (!entWriteFile('zip', archive, bytes, sess, io)) return 1;
  return code;
});
function entZipParse(bytes) {
  var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  var eocd = -1;
  for (var i = bytes.length - 22; i >= 0 && i >= bytes.length - 65557; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('cannot find zipfile directory');
  var count = view.getUint16(eocd + 10, true);
  var off = view.getUint32(eocd + 16, true);
  var entries = [];
  for (var n = 0; n < count; n++) {
    if (view.getUint32(off, true) !== 0x02014b50) {
      throw new Error('bad central directory');
    }
    var method = view.getUint16(off + 10, true);
    var crc = view.getUint32(off + 16, true);
    var compSize = view.getUint32(off + 20, true);
    var size = view.getUint32(off + 24, true);
    var nameLen = view.getUint16(off + 28, true);
    var extraLen = view.getUint16(off + 30, true);
    var commentLen = view.getUint16(off + 32, true);
    var extAttrs = view.getUint32(off + 38, true);
    var localOff = view.getUint32(off + 42, true);
    var name = dec(bytes.slice(off + 46, off + 46 + nameLen));
    var lNameLen = view.getUint16(localOff + 26, true);
    var lExtraLen = view.getUint16(localOff + 28, true);
    var dataOff = localOff + 30 + lNameLen + lExtraLen;
    entries.push({ name: name, method: method, crc: crc, size: size,
                   compSize: compSize, mode: (extAttrs >>> 16) & 0xffff,
                   data: bytes.slice(dataOff, dataOff + compSize),
                   time: view.getUint16(off + 12, true),
                   date: view.getUint16(off + 14, true) });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
async function entZipEntryData(entry) {
  var data;
  if (entry.method === 0) data = entry.data;
  else if (entry.method === 8) data = await entDecompress(entry.data, 'deflate-raw');
  else throw new Error('unsupported compression method ' + entry.method);
  if (entCrc32(data) !== entry.crc) throw new Error('CRC mismatch');
  return data;
}
entReg('unzip', async function (args, sess, io) {
  var usage = 'Usage: unzip [OPTION]... ARCHIVE [FILE]...\n' +
    'List, test or extract a zip archive.\n' +
    '  -l  list  -t  test  -p  extract to stdout  -q  quiet\n' +
    '  -o  overwrite without asking  -n  never overwrite\n' +
    '  -j  junk paths  -d DIR  extract into DIR  -v  verbose list';
  var list = false, test = false, pipe = false, quiet = false;
  var overwrite = false, never = false, junk = false, destDir = null;
  var plain = [];
  for (var i = 0; i < args.length; i++) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a === '-d') destDir = String(args[++i]);
    else if (/^-[a-zA-Z]+$/.test(a)) {
      for (var j = 1; j < a.length; j++) {
        var c = a.charAt(j);
        if (c === 'l' || c === 'v') list = true;
        else if (c === 't') test = true;
        else if (c === 'p') pipe = true;
        else if (c === 'q') quiet = true;
        else if (c === 'o') overwrite = true;
        else if (c === 'n') never = true;
        else if (c === 'j') junk = true;
        else if (c === 'd') { destDir = a.slice(j + 1) || String(args[++i]); break; }
        else { io.writeErr("unzip: invalid option -- '" + c + "'\n"); return 1; }
      }
    } else plain.push(a);
  }
  if (!plain.length) { io.writeErr('unzip: missing archive\n'); return 1; }
  var archive = plain.shift();
  var bytes = archive === '-' ? enc(io.stdin || '') : entRead(archive, sess.cwd);
  if (bytes == null && !/\.[a-zA-Z0-9]+$/.test(archive)) {
    bytes = entRead(archive + '.zip', sess.cwd);
    if (bytes != null) archive += '.zip';
  }
  if (bytes == null) {
    io.writeErr('unzip: ' + archive + ': No such file or directory\n');
    return 1;
  }
  var entries;
  try { entries = entZipParse(bytes); }
  catch (e) {
    io.writeErr('unzip: ' + archive + ': ' + e.message + '\n');
    return 1;
  }
  if (plain.length) {
    entries = entries.filter(function (e) {
      return plain.some(function (g) { return entGlobRe(g).test(e.name); });
    });
  }
  if (list) {
    io.write('Archive:  ' + archive + '\n' +
             '  Length      Date    Time    Name\n' +
             '---------  ---------- -----   ----\n');
    var total = 0;
    entries.forEach(function (e) {
      total += e.size;
      var date = ((e.date >> 9) + 1980) + '-' +
        String((e.date >> 5) & 15).padStart(2, '0') + '-' +
        String(e.date & 31).padStart(2, '0');
      var time = String(e.time >> 11).padStart(2, '0') + ':' +
        String((e.time >> 5) & 63).padStart(2, '0');
      io.write(entPad(e.size, 9) + '  ' + date + ' ' + time + '   ' +
               e.name + '\n');
    });
    io.write('---------                     -------\n' +
             entPad(total, 9) + '                     ' +
             entries.length + ' files\n');
    return 0;
  }
  var base = destDir ? normPath(destDir, sess.cwd) : sess.cwd;
  var code = 0;
  for (var ei = 0; ei < entries.length; ei++) {
    var entry = entries[ei];
    var isDir = entry.name.endsWith('/');
    var data;
    try { data = isDir ? new Uint8Array(0) : await entZipEntryData(entry); }
    catch (e) {
      io.writeErr('unzip: ' + entry.name + ': ' + e.message + '\n');
      code = 1; continue;
    }
    if (test) {
      if (!quiet) io.write('    testing: ' + entry.name + '   OK\n');
      continue;
    }
    if (pipe) { io.write(dec(data)); continue; }
    var rel = entSafeArchivePath(junk ? baseName(entry.name) : entry.name);
    if (rel == null) {
      io.writeErr('unzip: ' + entry.name + ': path traversal; skipping\n');
      code = 1; continue;
    }
    if (!rel) continue;
    var dest = normPath(rel, base);
    var parent = parentPath(dest), cur = '';
    parent.split('/').filter(Boolean).forEach(function (seg) {
      cur += '/' + seg;
      if (!entLstat(cur)) vfsMkdir(cur, '/');
    });
    if (isDir) {
      if (!entLstat(dest)) vfsMkdir(dest, '/');
      if (!quiet) io.write('   creating: ' + rel + '/\n');
      continue;
    }
    if (entLstat(dest) && never) {
      if (!quiet) io.write('  skipping: ' + rel + '\n');
      continue;
    }
    if (entLstat(dest) && !overwrite && !io.tty) {
      io.writeErr('unzip: ' + rel + ': already exists; use -o to overwrite\n');
      code = 1; continue;
    }
    var isLink = (entry.mode & 0o170000) === 0o120000;
    if (isLink) {
      if (entLstat(dest)) entRemoveRaw(dest);
      vfs.set(dest, node('link', dec(data), 0o777));
      if (!quiet) io.write('    linking: ' + rel + ' -> ' + dec(data) + '\n');
      continue;
    }
    if (!entWriteFile('unzip', dest, data, sess, io)) { code = 1; continue; }
    var n = entRawNode(dest);
    if (n && entry.mode) n.mode = entry.mode & 0o7777;
    if (!quiet) io.write('  inflating: ' + rel + '\n');
  }
  if (test && !code && !quiet) {
    io.write('No errors detected in compressed data of ' + archive + '.\n');
  }
  if (typeof scheduleRootSave === 'function') scheduleRootSave();
  return code;
});
entReg('zipinfo', function (args, sess, io) {
  return PROGRAMS.unzip(['-l'].concat(args), sess, io);
});
function entMd5(bytes) {
  var S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
           5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
           4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
           6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
  var K = [];
  for (var i = 0; i < 64; i++) {
    K.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);
  }
  var len = bytes.length;
  var padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[len] = 0x80;
  var view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, (len * 8) >>> 0, true);
  view.setUint32(padded.length - 4, Math.floor(len / 536870912), true);
  var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  function rotl(x, c) { return ((x << c) | (x >>> (32 - c))) >>> 0; }
  for (var off = 0; off < padded.length; off += 64) {
    var M = [];
    for (i = 0; i < 16; i++) M.push(view.getUint32(off + i * 4, true));
    var A = a0, B = b0, C = c0, D = d0;
    for (i = 0; i < 64; i++) {
      var F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + rotl(F, S[i])) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  return [a0, b0, c0, d0].map(function (word) {
    var out = '';
    for (var i = 0; i < 4; i++) {
      out += ((word >> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    }
    return out;
  }).join('');
}
function entHashImpl(prog, algo, args, sess, io) {
  return (async function () {
    var usage = 'Usage: ' + prog + ' [OPTION]... [FILE]...\n' +
      'Print or check ' + algo + ' checksums.\n' +
      '  -b, --binary  -t, --text  -c, --check  read checksums and verify\n' +
      '  --quiet  do not print OK lines  --status  print nothing\n' +
      'With no FILE, or -, read stdin.';
    var p = entArgs(prog, args, io, usage, {
      bool: 'btc',
      long: { binary: 'b', text: 't', check: 'c', quiet: '!quiet',
              status: '!status' }
    });
    if (p.help) return 0;
    if (p.err) return p.err;
    async function digest(bytes) {
      if (algo === 'MD5') return entMd5(bytes);
      if (typeof crypto === 'undefined' || !crypto.subtle) {
        throw new Error('WebCrypto subtle API unavailable');
      }
      var buf = await crypto.subtle.digest(algo, bytes);
      return Array.from(new Uint8Array(buf)).map(function (b) {
        return b.toString(16).padStart(2, '0');
      }).join('');
    }
    if (p.opts.c) {
      var input = entReadInputs(prog, p.pos, sess, io);
      if (input.code) return input.code;
      var code = 0, checked = 0;
      for (var ii = 0; ii < input.items.length; ii++) {
        var lines = linesOf(input.items[ii].text);
        for (var li = 0; li < lines.length; li++) {
          var m = lines[li].match(/^([0-9a-fA-F]+) ([ *])(.+)$/);
          if (!m) continue;
          checked++;
          var name = m[3];
          var data = name === '-' ? enc(io.stdin || '')
                                  : entRead(name, sess.cwd);
          if (data == null) {
            if (!p.opts.status) io.write(name + ': FAILED open or read\n');
            code = 1; continue;
          }
          var actual;
          try { actual = await digest(data); }
          catch (e) { io.writeErr(prog + ': ' + e.message + '\n'); return 1; }
          if (actual.toLowerCase() === m[1].toLowerCase()) {
            if (!p.opts.quiet && !p.opts.status) io.write(name + ': OK\n');
          } else {
            if (!p.opts.status) io.write(name + ': FAILED\n');
            code = 1;
          }
        }
      }
      if (!checked) {
        io.writeErr(prog + ': no properly formatted checksum lines found\n');
        return 1;
      }
      return code;
    }
    var files = p.pos.length ? p.pos : ['-'];
    var rc = 0;
    for (var i = 0; i < files.length; i++) {
      var f = files[i], data;
      if (f === '-') data = enc(io.stdin || '');
      else {
        var st = entStat(f, sess.cwd);
        if (!st) {
          io.writeErr(prog + ': ' + f + ': No such file or directory\n');
          rc = 1; continue;
        }
        if (st.type === 'dir') {
          io.writeErr(prog + ': ' + f + ': Is a directory\n');
          rc = 1; continue;
        }
        if (!entCan(sess, st, 4)) { entDeny(prog, f, io); rc = 1; continue; }
        data = entRead(f, sess.cwd);
      }
      try {
        io.write(await digest(data) + (p.opts.b ? ' *' : '  ') + f + '\n');
      } catch (e) {
        io.writeErr(prog + ': ' + e.message + '\n');
        return 1;
      }
    }
    return rc;
  })();
}
entReg('sha256sum', function (a, s, io) { return entHashImpl('sha256sum', 'SHA-256', a, s, io); });
entReg('sha1sum', function (a, s, io) { return entHashImpl('sha1sum', 'SHA-1', a, s, io); });
entReg('sha512sum', function (a, s, io) { return entHashImpl('sha512sum', 'SHA-512', a, s, io); });
entReg('md5sum', function (a, s, io) { return entHashImpl('md5sum', 'MD5', a, s, io); });
var ENT_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function entB64Encode(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i += 3) {
    var a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    var c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += ENT_B64.charAt(a >> 2) + ENT_B64.charAt(((a & 3) << 4) | (b >> 4)) +
      (i + 1 < bytes.length ? ENT_B64.charAt(((b & 15) << 2) | (c >> 6)) : '=') +
      (i + 2 < bytes.length ? ENT_B64.charAt(c & 63) : '=');
  }
  return out;
}
function entB64Decode(text, ignoreGarbage) {
  var clean = ignoreGarbage ? text.replace(/[^A-Za-z0-9+/=]/g, '')
                            : text.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) {
    throw new Error('invalid input');
  }
  var out = [];
  for (var i = 0; i < clean.length; i += 4) {
    var vals = [];
    for (var j = 0; j < 4; j++) {
      var ch = clean.charAt(i + j);
      vals.push(ch === '=' || ch === '' ? 0 : ENT_B64.indexOf(ch));
      if (vals[j] < 0) throw new Error('invalid input');
    }
    out.push((vals[0] << 2) | (vals[1] >> 4));
    if (clean.charAt(i + 2) !== '=' && clean.charAt(i + 2) !== '') {
      out.push(((vals[1] & 15) << 4) | (vals[2] >> 2));
    }
    if (clean.charAt(i + 3) !== '=' && clean.charAt(i + 3) !== '') {
      out.push(((vals[2] & 3) << 6) | vals[3]);
    }
  }
  return new Uint8Array(out);
}
entReg('base64', function (args, sess, io) {
  var usage = 'Usage: base64 [OPTION]... [FILE]\n' +
    'Base64 encode or decode FILE, or stdin, to stdout.\n' +
    '  -d, --decode  -w COLS, --wrap=COLS (default 76, 0 = no wrap)\n' +
    '  -i, --ignore-garbage';
  var p = entArgs('base64', args, io, usage, {
    bool: 'di', val: 'w',
    long: { decode: 'd', wrap: 'w', 'ignore-garbage': 'i' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (p.pos.length > 1) { io.writeErr('base64: extra operand\n'); return 1; }
  var input = entReadInputs('base64', p.pos, sess, io);
  if (input.code) return input.code;
  if (p.opts.d) {
    try {
      io.write(dec(entB64Decode(input.items[0].text, !!p.opts.i)));
    } catch (e) {
      io.writeErr('base64: invalid input\n');
      return 1;
    }
    return 0;
  }
  var wrap = p.opts.w ? Number(entOptVal(p.opts, 'w')) : 76;
  var encoded = entB64Encode(input.items[0].bytes);
  if (wrap > 0) {
    var lines = [];
    for (var i = 0; i < encoded.length; i += wrap) {
      lines.push(encoded.slice(i, i + wrap));
    }
    io.write(lines.join('\n') + (lines.length ? '\n' : ''));
  } else io.write(encoded + '\n');
  return 0;
});
entReg('base32', function (args, sess, io) {
  var usage = 'Usage: base32 [OPTION]... [FILE]\n' +
    'Base32 encode or decode.  -d, --decode  -w COLS  -i, --ignore-garbage';
  var p = entArgs('base32', args, io, usage, {
    bool: 'di', val: 'w',
    long: { decode: 'd', wrap: 'w', 'ignore-garbage': 'i' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var input = entReadInputs('base32', p.pos, sess, io);
  if (input.code) return input.code;
  var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  if (p.opts.d) {
    var clean = input.items[0].text.toUpperCase()
      .replace(p.opts.i ? /[^A-Z2-7=]/g : /\s+/g, '');
    var bits = 0, value = 0, out = [];
    for (var i = 0; i < clean.length; i++) {
      var ch = clean.charAt(i);
      if (ch === '=') break;
      var idx = alphabet.indexOf(ch);
      if (idx < 0) { io.writeErr('base32: invalid input\n'); return 1; }
      value = (value << 5) | idx;
      bits += 5;
      if (bits >= 8) {
        out.push((value >> (bits - 8)) & 0xff);
        bits -= 8;
      }
    }
    io.write(dec(new Uint8Array(out)));
    return 0;
  }
  var bytes = input.items[0].bytes, encoded = '', buffer = 0, bitsLeft = 0;
  bytes.forEach(function (b) {
    buffer = (buffer << 8) | b;
    bitsLeft += 8;
    while (bitsLeft >= 5) {
      encoded += alphabet.charAt((buffer >> (bitsLeft - 5)) & 31);
      bitsLeft -= 5;
    }
  });
  if (bitsLeft > 0) encoded += alphabet.charAt((buffer << (5 - bitsLeft)) & 31);
  while (encoded.length % 8) encoded += '=';
  var wrap = p.opts.w ? Number(entOptVal(p.opts, 'w')) : 76;
  if (wrap > 0) {
    var lines = [];
    for (var k = 0; k < encoded.length; k += wrap) lines.push(encoded.slice(k, k + wrap));
    io.write(lines.join('\n') + (lines.length ? '\n' : ''));
  } else io.write(encoded + '\n');
  return 0;
});

/* ---- byte / misc text tools ---- */
function entByteInputs(prog, files, sess, io) {
  var input = entReadInputs(prog, files, sess, io);
  return { bytes: entConcatBytes(input.items.map(function (f) { return f.bytes; })),
           code: input.code, items: input.items };
}
entReg('hexdump', function (args, sess, io) {
  var usage = 'Usage: hexdump [OPTION]... [FILE]...\n' +
    '  -C, --canonical  hex+ASCII  -c  one-byte characters\n' +
    '  -e FORMAT  simple format units: "text" N/B "%02x" style\n' +
    '  -n LENGTH  -s SKIP  -v  do not compress repeated lines\n' +
    'Default: two-byte hex words.';
  var p = entArgs('hexdump', args, io, usage, {
    bool: 'Ccv', val: 'ens',
    long: { canonical: 'C', 'no-squeezing': 'v' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var input = entByteInputs('hexdump', p.pos, sess, io);
  if (input.code) return input.code;
  var bytes = input.bytes;
  var skip = p.opts.s ? entParseSize(entOptVal(p.opts, 's')) || 0 : 0;
  bytes = bytes.slice(skip);
  if (p.opts.n) bytes = bytes.slice(0, entParseSize(entOptVal(p.opts, 'n')));
  if (p.opts.e) {
    var fmt = entOptVal(p.opts, 'e'), units = [], re;
    var tokenRe = /"([^"]*)"|(\d*)\/(\d+)\s+"([^"]*)"|(\d+)\s+"([^"]*)"/g;
    while ((re = tokenRe.exec(fmt)) !== null) {
      if (re[1] != null) units.push({ literal: re[1] });
      else if (re[4] != null) {
        units.push({ count: re[2] ? Number(re[2]) : 1,
                     size: Number(re[3]), fmt: re[4] });
      } else units.push({ count: Number(re[5]), size: 1, fmt: re[6] });
    }
    if (!units.length) { io.writeErr('hexdump: bad format\n'); return 1; }
    var blockSize = units.reduce(function (a, u) {
      return a + (u.literal ? 0 : u.count * u.size);
    }, 0) || 16;
    for (var off = 0; off < bytes.length; off += blockSize) {
      var cursor = off, line = '';
      units.forEach(function (u) {
        if (u.literal) {
          line += u.literal.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
          return;
        }
        for (var k = 0; k < u.count && cursor < bytes.length; k++) {
          var value = 0;
          for (var b = 0; b < u.size && cursor + b < bytes.length; b++) {
            value |= bytes[cursor + b] << (8 * b);
          }
          line += entSprintf(u.fmt.replace(/%([0-9]*)([xXodiu])/g, '%$1$2'),
                             [value]);
          cursor += u.size;
        }
      });
      io.write(line);
      if (!/\n$/.test(line)) io.write('\n');
    }
    return 0;
  }
  var width = p.opts.c ? 16 : 16;
  var prevLine = null, starred = false;
  for (var o = 0; o < bytes.length; o += width) {
    var slice = bytes.slice(o, o + width), lineText;
    if (p.opts.C) {
      var hex = Array.from(slice).map(function (b) {
        return b.toString(16).padStart(2, '0');
      });
      var left = hex.slice(0, 8).join(' ');
      var right = hex.slice(8).join(' ');
      var ascii = Array.from(slice).map(function (b) {
        return b >= 32 && b < 127 ? String.fromCharCode(b) : '.';
      }).join('');
      lineText = (o + skip).toString(16).padStart(8, '0') + '  ' +
        entPad(left, 23, true) + '  ' + entPad(right, 23, true) +
        '  |' + ascii + '|\n';
    } else if (p.opts.c) {
      var chars = Array.from(slice).map(function (b) {
        if (b === 0) return '\\0';
        if (b === 10) return '\\n';
        if (b === 9) return '\\t';
        if (b === 13) return '\\r';
        return b >= 32 && b < 127 ? String.fromCharCode(b)
                                  : b.toString(8).padStart(3, '0');
      });
      lineText = (o + skip).toString(16).padStart(7, '0') + ' ' +
        chars.map(function (c) { return entPad(c, 4); }).join('') + '\n';
    } else {
      var words = [];
      for (var w = 0; w < slice.length; w += 2) {
        var value = slice[w] | ((slice[w + 1] || 0) << 8);
        words.push(value.toString(16).padStart(4, '0'));
      }
      lineText = (o + skip).toString(16).padStart(7, '0') + ' ' +
        words.join(' ') + '\n';
    }
    var comparable = lineText.slice(lineText.indexOf(' ') + 1);
    if (!p.opts.v && comparable === prevLine && slice.length === width) {
      if (!starred) { io.write('*\n'); starred = true; }
    } else {
      io.write(lineText);
      starred = false;
    }
    prevLine = comparable;
  }
  io.write((bytes.length + skip).toString(16)
    .padStart(p.opts.C ? 8 : 7, '0') + '\n');
  return 0;
});
entReg('od', function (args, sess, io) {
  var usage = 'Usage: od [OPTION]... [FILE]...\n' +
    'Dump files in octal and other formats.\n' +
    '  -A x|d|o|n  address radix  -t TYPE  x1 x2 x4 d1 d2 d4 o1 o2 u1 c a\n' +
    '  -c characters  -x hex words  -d decimal words  -o octal words\n' +
    '  -b octal bytes  -j SKIP  -N COUNT  -v  -w WIDTH';
  var p = entArgs('od', args, io, usage, {
    bool: 'cxdobv', val: 'AtjNw',
    long: { 'address-radix': 'A', format: 't', 'skip-bytes': 'j',
            'read-bytes': 'N', width: 'w' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var type = p.opts.t ? entOptVal(p.opts, 't')
    : p.opts.c ? 'c' : p.opts.x ? 'x2' : p.opts.d ? 'd2'
    : p.opts.b ? 'o1' : 'o2';
  var input = entByteInputs('od', p.pos, sess, io);
  if (input.code) return input.code;
  var bytes = input.bytes;
  var skip = p.opts.j ? entParseSize(entOptVal(p.opts, 'j')) || 0 : 0;
  bytes = bytes.slice(skip);
  if (p.opts.N) bytes = bytes.slice(0, entParseSize(entOptVal(p.opts, 'N')));
  var size = /[1248]$/.test(type) ? Number(type.slice(-1)) : 1;
  var kind = type.charAt(0);
  var width = p.opts.w ? Number(entOptVal(p.opts, 'w')) : 16;
  var radix = entOptVal(p.opts, 'A', 'o');
  function addr(n) {
    if (radix === 'n') return '';
    if (radix === 'x') return n.toString(16).padStart(7, '0') + ' ';
    if (radix === 'd') return String(n).padStart(7, '0') + ' ';
    return n.toString(8).padStart(7, '0') + ' ';
  }
  var prev = null, starred = false;
  for (var off = 0; off < bytes.length; off += width) {
    var slice = bytes.slice(off, off + width);
    var cells = [];
    for (var i = 0; i < slice.length; i += size) {
      var value = 0;
      for (var b = 0; b < size && i + b < slice.length; b++) {
        value += slice[i + b] * Math.pow(256, b);
      }
      if (kind === 'c') {
        var ch = slice[i];
        cells.push(entPad(ch === 0 ? '\\0' : ch === 10 ? '\\n'
          : ch === 9 ? '\\t' : ch === 13 ? '\\r'
          : ch >= 32 && ch < 127 ? String.fromCharCode(ch)
          : ch.toString(8).padStart(3, '0'), 4));
      } else if (kind === 'a') {
        var names = ['nul', 'soh', 'stx', 'etx', 'eot', 'enq', 'ack', 'bel',
                     'bs', 'ht', 'nl', 'vt', 'ff', 'cr', 'so', 'si'];
        var ch2 = slice[i];
        cells.push(entPad(ch2 < 16 ? names[ch2]
          : ch2 === 32 ? 'sp' : ch2 === 127 ? 'del'
          : ch2 > 32 && ch2 < 127 ? String.fromCharCode(ch2)
          : ch2.toString(8), 4));
      } else if (kind === 'x') {
        cells.push(' ' + value.toString(16).padStart(size * 2, '0'));
      } else if (kind === 'd') {
        var signed = value >= Math.pow(256, size) / 2
          ? value - Math.pow(256, size) : value;
        cells.push(entPad(signed, size * 3 + 2));
      } else if (kind === 'u') {
        cells.push(entPad(value, size * 3 + 2));
      } else {
        cells.push(entPad(value.toString(8), size * 3 + 1));
      }
    }
    var body = cells.join('');
    if (!p.opts.v && body === prev && slice.length === width) {
      if (!starred) { io.write('*\n'); starred = true; }
    } else {
      io.write(addr(off + skip) + body + '\n');
      starred = false;
    }
    prev = body;
  }
  io.write(addr(bytes.length + skip).replace(/ $/, '') + '\n');
  return 0;
});
entReg('strings', function (args, sess, io) {
  var usage = 'Usage: strings [OPTION]... [FILE]...\n' +
    'Print printable character sequences in files.\n' +
    '  -n MIN  minimum length (default 4)  -t x|d|o  print offset\n' +
    '  -a  scan whole file (accepted)';
  var p = entArgs('strings', args, io, usage, {
    bool: 'a', val: 'nt'
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var min = p.opts.n ? Number(entOptVal(p.opts, 'n')) : 4;
  var input = entByteInputs('strings', p.pos, sess, io);
  if (input.code) return input.code;
  var bytes = input.bytes, start = -1;
  function flush(end) {
    if (start >= 0 && end - start >= min) {
      var text = dec(bytes.slice(start, end));
      if (p.opts.t) {
        var radix = entOptVal(p.opts, 't');
        var offset = radix === 'x' ? start.toString(16)
          : radix === 'o' ? start.toString(8) : String(start);
        io.write(entPad(offset, 7) + ' ' + text + '\n');
      } else io.write(text + '\n');
    }
    start = -1;
  }
  for (var i = 0; i < bytes.length; i++) {
    var b = bytes[i];
    if ((b >= 32 && b < 127) || b === 9) {
      if (start < 0) start = i;
    } else flush(i);
  }
  flush(bytes.length);
  return 0;
});
entReg('seq', function (args, sess, io) {
  var usage = 'Usage: seq [OPTION]... LAST\n' +
    '       seq [OPTION]... FIRST INCREMENT LAST\n' +
    'Print a sequence of numbers.\n' +
    '  -w, --equal-width  -s SEP, --separator=SEP  -f FORMAT, --format=FORMAT';
  var p = entArgs('seq', args, io, usage, {
    bool: 'w', val: 'sf', negNum: true,
    long: { 'equal-width': 'w', separator: 's', format: 'f' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var nums = p.pos.map(Number);
  if (!nums.length || nums.length > 3 || nums.some(isNaN)) {
    io.writeErr('seq: missing or invalid operand\n');
    return 1;
  }
  var first = nums.length === 1 ? 1 : nums[0];
  var incr = nums.length === 3 ? nums[1] : 1;
  var last = nums[nums.length - 1];
  if (incr === 0) { io.writeErr('seq: zero increment\n'); return 1; }
  var values = [];
  for (var v = first, guard = 0; guard < 1000000; v += incr, guard++) {
    if (incr > 0 && v > last + 1e-12) break;
    if (incr < 0 && v < last - 1e-12) break;
    values.push(Math.round(v * 1e12) / 1e12);
  }
  var sep = p.opts.s ? entOptVal(p.opts, 's') : '\n';
  var fmt = p.opts.f ? entOptVal(p.opts, 'f') : null;
  var rendered = values.map(function (n) {
    return fmt ? entSprintf(fmt, [n]) : String(n);
  });
  if (p.opts.w && rendered.length) {
    var width = Math.max.apply(null, rendered.map(function (s) { return s.length; }));
    rendered = rendered.map(function (s) {
      return s.charAt(0) === '-' ? '-' + s.slice(1).padStart(width - 1, '0')
                                 : s.padStart(width, '0');
    });
  }
  if (rendered.length) io.write(rendered.join(sep) + '\n');
  return 0;
});
entReg('yes', function (args, sess, io) {
  var usage = 'Usage: yes [STRING]...\n' +
    'Repeatedly output a line with STRING, or y.\n' +
    'Note: output stops after 1 MiB in this kernel so pipes terminate.';
  if (args.indexOf('--help') >= 0) { io.write(usage + '\n'); return 0; }
  var line = (args.length ? args.join(' ') : 'y') + '\n';
  var chunk = line.repeat(Math.max(1, Math.floor(65536 / line.length)));
  var written = 0;
  while (written < 1048576) {
    var piece = chunk.slice(0, 1048576 - written);
    io.write(piece);
    written += piece.length;
  }
  return 0;
});
function entSimpleText(prog, usage, def, transform) {
  entReg(prog, function (args, sess, io) {
    var p = entArgs(prog, args, io, usage, def || {});
    if (p.help) return 0;
    if (p.err) return p.err;
    var input = entReadInputs(prog, p.pos, sess, io);
    input.items.forEach(function (f) { io.write(transform(f.text, p, io)); });
    return input.code;
  });
}
entSimpleText('tac',
  'Usage: tac [OPTION]... [FILE]...\n' +
  'Concatenate and print files in reverse line order.\n' +
  '  -s SEP, --separator=SEP  use SEP as record separator',
  { val: 's', long: { separator: 's' } },
  function (text, p) {
    if (p.opts.s) {
      var sep = entOptVal(p.opts, 's');
      var parts = text.split(sep);
      if (parts.length && parts[parts.length - 1] === '') parts.pop();
      return parts.reverse().map(function (x) { return x + sep; }).join('');
    }
    var lines = linesOf(text).reverse();
    return lines.length ? lines.join('\n') + '\n' : '';
  });
entSimpleText('rev', 'Usage: rev [FILE]...\nReverse lines characterwise.', {},
  function (text) {
    var lines = linesOf(text).map(function (l) {
      return Array.from(l).reverse().join('');
    });
    return lines.length ? lines.join('\n') + '\n' : '';
  });
entReg('nl', function (args, sess, io) {
  var usage = 'Usage: nl [OPTION]... [FILE]...\n' +
    'Write each FILE with line numbers added.\n' +
    '  -b a|t|n  number all / nonempty / none (default t)\n' +
    '  -n ln|rn|rz  number format  -w WIDTH  -s SEP\n' +
    '  -v START  first number  -i INCREMENT';
  var p = entArgs('nl', args, io, usage, {
    val: 'bnw svi'.replace(/ /g, ''),
    long: { 'body-numbering': 'b', 'number-format': 'n',
            'number-width': 'w', 'number-separator': 's',
            'starting-line-number': 'v', 'line-increment': 'i' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var style = entOptVal(p.opts, 'b', 't');
  var format = entOptVal(p.opts, 'n', 'rn');
  var width = Number(entOptVal(p.opts, 'w', 6));
  var sep = p.opts.s ? entOptVal(p.opts, 's') : '\t';
  var number = Number(entOptVal(p.opts, 'v', 1));
  var incr = Number(entOptVal(p.opts, 'i', 1));
  var input = entReadInputs('nl', p.pos, sess, io);
  input.items.forEach(function (f) {
    linesOf(f.text).forEach(function (line) {
      var numbered = style === 'a' || (style === 't' && line !== '');
      if (!numbered) { io.write(entPad('', width) + sep + line + '\n'); return; }
      var num = format === 'rz' ? String(number).padStart(width, '0')
        : format === 'ln' ? entPad(number, width, true)
        : entPad(number, width);
      io.write(num + sep + line + '\n');
      number += incr;
    });
  });
  return input.code;
});
entSimpleText('fold',
  'Usage: fold [OPTION]... [FILE]...\n' +
  'Wrap input lines to fit a width.\n' +
  '  -w WIDTH, --width=WIDTH (default 80)  -s, --spaces  break at spaces',
  { bool: 'sb', val: 'w', long: { width: 'w', spaces: 's', bytes: 'b' } },
  function (text, p) {
    var width = Number(entOptVal(p.opts, 'w', 80)) || 80;
    var out = [];
    linesOf(text).forEach(function (line) {
      var rest = line;
      while (rest.length > width) {
        var cut = width;
        if (p.opts.s) {
          var space = rest.lastIndexOf(' ', width);
          if (space > 0) cut = space + 1;
        }
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      out.push(rest);
    });
    return out.length ? out.join('\n') + '\n' : '';
  });
function entTabStops(spec) {
  if (!spec) return [8];
  return String(spec).split(',').map(Number).filter(function (n) { return n > 0; });
}
function entNextTab(col, stops) {
  for (var i = 0; i < stops.length; i++) {
    if (col < stops[i]) return stops[i];
  }
  var last = stops[stops.length - 1] || 8;
  var step = stops.length > 1 ? last - stops[stops.length - 2] : last;
  if (step <= 0) step = 8;
  return col + (step - (col - last) % step || step);
}
entSimpleText('expand',
  'Usage: expand [OPTION]... [FILE]...\n' +
  'Convert tabs to spaces.  -t N[,N]... tab stops  -i, --initial',
  { bool: 'i', val: 't', long: { initial: 'i', tabs: 't' } },
  function (text, p) {
    var stops = entTabStops(p.opts.t ? entOptVal(p.opts, 't') : null);
    return linesOf(text).map(function (line) {
      var out = '', col = 0, seenNonBlank = false;
      for (var i = 0; i < line.length; i++) {
        var ch = line.charAt(i);
        if (ch === '\t' && !(p.opts.i && seenNonBlank)) {
          var next = entNextTab(col, stops);
          out += ' '.repeat(next - col);
          col = next;
        } else {
          out += ch;
          col++;
          if (ch !== ' ') seenNonBlank = true;
        }
      }
      return out;
    }).join('\n') + (text ? '\n' : '');
  });
entSimpleText('unexpand',
  'Usage: unexpand [OPTION]... [FILE]...\n' +
  'Convert leading spaces to tabs.  -t N tab stops  -a, --all\n' +
  '  --first-only  convert only leading sequences (default)',
  { bool: 'a', val: 't', long: { all: 'a', tabs: 't',
                                 'first-only': '!firstOnly' } },
  function (text, p) {
    var stops = entTabStops(p.opts.t ? entOptVal(p.opts, 't') : null);
    var tabWidth = stops[0] || 8;
    return linesOf(text).map(function (line) {
      if (p.opts.a) {
        return line.replace(new RegExp(' {' + tabWidth + '}', 'g'), '\t');
      }
      var m = line.match(/^ +/);
      if (!m) return line;
      var spaces = m[0].length;
      var tabs = Math.floor(spaces / tabWidth);
      return '\t'.repeat(tabs) + ' '.repeat(spaces % tabWidth) +
             line.slice(spaces);
    }).join('\n') + (text ? '\n' : '');
  });
entReg('paste', function (args, sess, io) {
  var usage = 'Usage: paste [OPTION]... [FILE]...\n' +
    'Merge lines of files side by side.\n' +
    '  -d LIST, --delimiters=LIST  cycle through LIST (default TAB)\n' +
    '  -s, --serial  paste one file at a time';
  var p = entArgs('paste', args, io, usage, {
    bool: 's', val: 'd',
    long: { delimiters: 'd', serial: 's' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var delims = entTrSet(entOptVal(p.opts, 'd', '\t'));
  if (!delims.length) delims = ['\t'];
  var input = entReadInputs('paste', p.pos, sess, io);
  var filesLines = input.items.map(function (f) { return linesOf(f.text); });
  if (p.opts.s) {
    filesLines.forEach(function (lines) {
      var out = '';
      lines.forEach(function (line, idx) {
        if (idx) out += delims[(idx - 1) % delims.length];
        out += line;
      });
      io.write(out + '\n');
    });
    return input.code;
  }
  var max = Math.max.apply(null, filesLines.map(function (l) { return l.length; })
    .concat([0]));
  for (var i = 0; i < max; i++) {
    var out = '';
    filesLines.forEach(function (lines, idx) {
      if (idx) out += delims[(idx - 1) % delims.length];
      out += lines[i] || '';
    });
    io.write(out + '\n');
  }
  return input.code;
});
entReg('join', function (args, sess, io) {
  var usage = 'Usage: join [OPTION]... FILE1 FILE2\n' +
    'Join lines of two files on a common field (files must be sorted).\n' +
    '  -t CHAR  field separator  -1 FIELD  -2 FIELD  join fields\n' +
    '  -a 1|2  also print unpairable lines  -e EMPTY  replace missing\n' +
    '  -i, --ignore-case  -o FORMAT  output format (e.g. 1.1,2.2)';
  var p = entArgs('join', args, io, usage, {
    bool: 'i', val: 't12aeo',
    long: { 'ignore-case': 'i' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (p.pos.length !== 2) { io.writeErr('join: missing operand\n'); return 1; }
  var input = entReadInputs('join', p.pos, sess, io);
  if (input.code) return input.code;
  var sep = p.opts.t ? entOptVal(p.opts, 't') : null;
  var field1 = Number(entOptVal(p.opts, '1', 1)) - 1;
  var field2 = Number(entOptVal(p.opts, '2', 1)) - 1;
  function fields(line) {
    return sep != null ? line.split(sep)
      : line.trim() === '' ? [] : line.trim().split(/\s+/);
  }
  function keyOf(line, field) {
    var value = fields(line)[field] || '';
    return p.opts.i ? value.toLowerCase() : value;
  }
  var linesA = linesOf(input.items[0].text);
  var linesB = linesOf(input.items[1].text);
  var mapB = {};
  linesB.forEach(function (line) {
    var k = keyOf(line, field2);
    (mapB[k] = mapB[k] || []).push(line);
  });
  var matchedB = {};
  var outSep = sep != null ? sep : ' ';
  var empty = p.opts.e ? entOptVal(p.opts, 'e') : '';
  function formatOut(lineA, lineB) {
    if (p.opts.o) {
      return entOptVal(p.opts, 'o').split(',').map(function (spec) {
        if (spec === '0') return keyOf(lineA || lineB, lineA ? field1 : field2);
        var parts = spec.split('.');
        var src = parts[0] === '1' ? lineA : lineB;
        if (!src) return empty;
        return fields(src)[Number(parts[1]) - 1] || empty;
      }).join(outSep);
    }
    var fa = lineA ? fields(lineA) : [];
    var fb = lineB ? fields(lineB) : [];
    var key = lineA ? fa[field1] : fb[field2];
    var rest = fa.filter(function (_v, idx) { return idx !== field1; })
      .concat(fb.filter(function (_v, idx) { return idx !== field2; }));
    return [key].concat(rest).join(outSep);
  }
  linesA.forEach(function (lineA) {
    var k = keyOf(lineA, field1);
    var matches = mapB[k] || [];
    if (!matches.length) {
      if ((p.opts.a || []).indexOf('1') >= 0) io.write(formatOut(lineA, null) + '\n');
      return;
    }
    matchedB[k] = true;
    matches.forEach(function (lineB) {
      io.write(formatOut(lineA, lineB) + '\n');
    });
  });
  if ((p.opts.a || []).indexOf('2') >= 0) {
    linesB.forEach(function (lineB) {
      if (!matchedB[keyOf(lineB, field2)]) {
        io.write(formatOut(null, lineB) + '\n');
      }
    });
  }
  return 0;
});
entReg('comm', function (args, sess, io) {
  var usage = 'Usage: comm [OPTION]... FILE1 FILE2\n' +
    'Compare two sorted files line by line.\n' +
    '  -1  suppress lines unique to FILE1  -2  unique to FILE2\n' +
    '  -3  suppress lines common to both  --output-delimiter=STR';
  var p = entArgs('comm', args, io, usage, {
    bool: '123',
    long: { 'output-delimiter': '=delim', 'check-order': '!check' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (p.pos.length !== 2) { io.writeErr('comm: missing operand\n'); return 1; }
  var input = entReadInputs('comm', p.pos, sess, io);
  if (input.code) return input.code;
  var a = linesOf(input.items[0].text), b = linesOf(input.items[1].text);
  var delim = p.opts.delim != null ? p.opts.delim : '\t';
  var i = 0, j = 0;
  function emit(col, line) {
    if (col === 1 && p.opts['1']) return;
    if (col === 2 && p.opts['2']) return;
    if (col === 3 && p.opts['3']) return;
    var prefix = '';
    if (col >= 2 && !p.opts['1']) prefix += delim;
    if (col === 3 && !p.opts['2']) prefix += delim;
    io.write(prefix + line + '\n');
  }
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { emit(3, a[i]); i++; j++; }
    else if (a[i] < b[j]) { emit(1, a[i]); i++; }
    else { emit(2, b[j]); j++; }
  }
  while (i < a.length) emit(1, a[i++]);
  while (j < b.length) emit(2, b[j++]);
  return 0;
});
entReg('split', function (args, sess, io) {
  var usage = 'Usage: split [OPTION]... [INPUT [PREFIX]]\n' +
    'Split a file into pieces (default PREFIX x, 1000 lines each).\n' +
    '  -l N, --lines=N  -b SIZE, --bytes=SIZE  -d, --numeric-suffixes\n' +
    '  -a N, --suffix-length=N  --verbose';
  var p = entArgs('split', args, io, usage, {
    bool: 'd', val: 'lba',
    long: { lines: 'l', bytes: 'b', 'numeric-suffixes': 'd',
            'suffix-length': 'a', verbose: '!verbose' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var input = entReadInputs('split', p.pos.slice(0, 1), sess, io);
  if (input.code) return input.code;
  var prefix = p.pos[1] || 'x';
  var suffixLen = Number(entOptVal(p.opts, 'a', 2));
  function suffix(n) {
    if (p.opts.d) return String(n).padStart(suffixLen, '0');
    var out = '';
    for (var k = 0; k < suffixLen; k++) {
      out = String.fromCharCode(97 + n % 26) + out;
      n = Math.floor(n / 26);
    }
    return out;
  }
  var pieces = [];
  if (p.opts.b) {
    var size = entParseSize(entOptVal(p.opts, 'b'));
    if (!size) { io.writeErr('split: invalid number of bytes\n'); return 1; }
    var bytes = input.items[0].bytes;
    for (var off = 0; off < bytes.length; off += size) {
      pieces.push(bytes.slice(off, off + size));
    }
    if (!pieces.length) pieces.push(new Uint8Array(0));
  } else {
    var per = Number(entOptVal(p.opts, 'l', 1000));
    var lines = linesOf(input.items[0].text);
    for (var i = 0; i < lines.length; i += per) {
      pieces.push(lines.slice(i, i + per).join('\n') + '\n');
    }
    if (!pieces.length) pieces.push('');
  }
  var code = 0;
  pieces.forEach(function (piece, idx) {
    var name = prefix + suffix(idx);
    if (!entWriteFile('split', name, piece, sess, io)) { code = 1; return; }
    if (p.opts.verbose) io.write("creating file '" + name + "'\n");
  });
  return code;
});
function entStrftime(fmt, date, utc) {
  var days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday',
              'Friday', 'Saturday'];
  var months = ['January', 'February', 'March', 'April', 'May', 'June',
                'July', 'August', 'September', 'October', 'November',
                'December'];
  function g(method) { return utc ? date['getUTC' + method]() : date['get' + method](); }
  var year = g('FullYear'), month = g('Month'), day = g('Date');
  var hour = g('Hours'), min = g('Minutes'), sec = g('Seconds');
  var dow = g('Day');
  var start = utc ? Date.UTC(year, 0, 0) : new Date(year, 0, 0).getTime();
  var yday = Math.floor((date.getTime() - start) / 86400000);
  var hour12 = hour % 12 === 0 ? 12 : hour % 12;
  var tzOffset = utc ? 0 : -date.getTimezoneOffset();
  var tzSign = tzOffset >= 0 ? '+' : '-';
  var tzAbs = Math.abs(tzOffset);
  var tz = tzSign + String(Math.floor(tzAbs / 60)).padStart(2, '0') +
           String(tzAbs % 60).padStart(2, '0');
  var tzName = 'UTC';
  if (!utc) {
    try {
      var parts = new Intl.DateTimeFormat('en-US',
        { timeZoneName: 'short' }).formatToParts(date);
      var found = parts.filter(function (x) { return x.type === 'timeZoneName'; })[0];
      if (found) tzName = found.value;
    } catch (e) { tzName = tz; }
  }
  var map = {
    Y: String(year).padStart(4, '0'), y: String(year % 100).padStart(2, '0'),
    C: String(Math.floor(year / 100)).padStart(2, '0'),
    m: String(month + 1).padStart(2, '0'),
    b: months[month].slice(0, 3), h: months[month].slice(0, 3),
    B: months[month], d: String(day).padStart(2, '0'),
    e: String(day).padStart(2, ' '), a: days[dow].slice(0, 3), A: days[dow],
    H: String(hour).padStart(2, '0'), k: String(hour).padStart(2, ' '),
    I: String(hour12).padStart(2, '0'), l: String(hour12).padStart(2, ' '),
    M: String(min).padStart(2, '0'), S: String(sec).padStart(2, '0'),
    p: hour < 12 ? 'AM' : 'PM', P: hour < 12 ? 'am' : 'pm',
    j: String(yday).padStart(3, '0'), u: String(dow === 0 ? 7 : dow),
    w: String(dow), s: String(Math.floor(date.getTime() / 1000)),
    z: tz, Z: tzName, n: '\n', t: '\t', '%': '%',
    F: String(year).padStart(4, '0') + '-' + String(month + 1).padStart(2, '0') +
       '-' + String(day).padStart(2, '0'),
    T: String(hour).padStart(2, '0') + ':' + String(min).padStart(2, '0') +
       ':' + String(sec).padStart(2, '0'),
    R: String(hour).padStart(2, '0') + ':' + String(min).padStart(2, '0'),
    r: String(hour12).padStart(2, '0') + ':' + String(min).padStart(2, '0') +
       ':' + String(sec).padStart(2, '0') + ' ' + (hour < 12 ? 'AM' : 'PM'),
    D: String(month + 1).padStart(2, '0') + '/' + String(day).padStart(2, '0') +
       '/' + String(year % 100).padStart(2, '0'),
    U: String(Math.floor((yday + 6 - dow) / 7)).padStart(2, '0'),
    W: String(Math.floor((yday + 6 - ((dow + 6) % 7)) / 7)).padStart(2, '0'),
    V: String(Math.ceil(yday / 7)).padStart(2, '0')
  };
  return String(fmt).replace(/%([A-Za-z%])/g, function (whole, ch) {
    return map[ch] != null ? map[ch] : whole;
  });
}
entReg('date', function (args, sess, io) {
  var usage = 'Usage: date [OPTION]... [+FORMAT]\n' +
    'Display the current time, or a time given by -d.\n' +
    '  -u, --utc  -d DATE, --date=DATE (@EPOCH, ISO, tomorrow, +1 day)\n' +
    '  -r FILE, --reference=FILE  -I[FMT], --iso-8601  -R, --rfc-email\n' +
    'FORMAT: %Y %m %d %H %M %S %s %A %a %B %b %p %j %F %T %z %Z %% ...';
  var utc = false, when = null, format = null, iso = null, rfc = false;
  for (var i = 0; i < args.length; i++) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a.charAt(0) === '+') format = a.slice(1);
    else if (a === '-u' || a === '--utc' || a === '--universal') utc = true;
    else if (a === '-R' || a === '--rfc-email' || a === '--rfc-2822') rfc = true;
    else if (a === '-d' || a === '--date') {
      when = entParseDateSpec(args[++i]);
      if (when == null) { io.writeErr('date: invalid date\n'); return 1; }
    } else if (a.indexOf('--date=') === 0) {
      when = entParseDateSpec(a.slice(7));
      if (when == null) { io.writeErr('date: invalid date\n'); return 1; }
    } else if (a === '-r' || a === '--reference') {
      var st = entStat(args[++i], sess.cwd);
      if (!st) {
        io.writeErr('date: ' + args[i] + ': No such file or directory\n');
        return 1;
      }
      when = st.mtime;
    } else if (a === '-I' || a.indexOf('--iso-8601') === 0) {
      iso = a.indexOf('=') >= 0 ? a.slice(a.indexOf('=') + 1) : 'date';
    } else if (a.indexOf('-I') === 0) iso = a.slice(2) || 'date';
    else if (/^-[uR]+$/.test(a)) {
      if (a.indexOf('u') >= 0) utc = true;
      if (a.indexOf('R') >= 0) rfc = true;
    } else {
      io.writeErr("date: invalid option -- '" + a.charAt(1) + "'\n");
      return 1;
    }
  }
  var date = new Date(when == null ? Date.now() : when);
  if (format != null) io.write(entStrftime(format, date, utc) + '\n');
  else if (iso) {
    var isoText = iso === 'date' ? entStrftime('%F', date, utc)
      : entStrftime('%F' + 'T%T%z', date, utc)
          .replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    io.write(isoText + '\n');
  } else if (rfc) {
    io.write(entStrftime('%a, %d %b %Y %T %z', date, utc) + '\n');
  } else {
    io.write(entStrftime('%a %b %e %T %Z %Y', date, utc) + '\n');
  }
  return 0;
}, true);
entReg('cal', function (args, sess, io) {
  var usage = 'Usage: cal [OPTION]... [[month] year]\n' +
    'Display a calendar.  -m, --monday  weeks start Monday\n' +
    '  -y, --year  whole year  -3  previous/current/next month';
  var p = entArgs('cal', args, io, usage, {
    bool: 'my3', long: { monday: 'm', year: 'y' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var now = new Date();
  var month = now.getMonth(), year = now.getFullYear();
  if (p.pos.length === 1) {
    if (Number(p.pos[0]) > 12) { year = Number(p.pos[0]); p.opts.y = true; }
    else month = Number(p.pos[0]) - 1;
  } else if (p.pos.length >= 2) {
    month = Number(p.pos[0]) - 1;
    year = Number(p.pos[1]);
  }
  if (isNaN(month) || isNaN(year) || month < 0 || month > 11) {
    io.writeErr('cal: invalid month or year\n');
    return 1;
  }
  var months = ['January', 'February', 'March', 'April', 'May', 'June',
                'July', 'August', 'September', 'October', 'November',
                'December'];
  function render(m, y) {
    var title = months[m] + ' ' + y;
    var out = entPad(title, Math.floor((20 + title.length) / 2), true) + '\n';
    out += (p.opts.m ? 'Mo Tu We Th Fr Sa Su' : 'Su Mo Tu We Th Fr Sa') + '\n';
    var first = new Date(y, m, 1).getDay();
    var offset = p.opts.m ? (first + 6) % 7 : first;
    var days = new Date(y, m + 1, 0).getDate();
    var cells = [];
    for (var i = 0; i < offset; i++) cells.push('  ');
    for (var d = 1; d <= days; d++) cells.push(String(d).padStart(2, ' '));
    while (cells.length % 7) cells.push('  ');
    for (var r = 0; r < cells.length; r += 7) {
      out += cells.slice(r, r + 7).join(' ').replace(/\s+$/, '') + '\n';
    }
    return out;
  }
  if (p.opts.y) {
    for (var m = 0; m < 12; m++) {
      io.write(render(m, year));
      if (m < 11) io.write('\n');
    }
  } else if (p.opts['3']) {
    [[month - 1, year], [month, year], [month + 1, year]].forEach(function (pair, idx) {
      var m = pair[0], y = pair[1];
      if (m < 0) { m = 11; y--; }
      if (m > 11) { m = 0; y++; }
      io.write(render(m, y));
      if (idx < 2) io.write('\n');
    });
  } else io.write(render(month, year));
  return 0;
});

/* ---- system commands ---- */
function entHostname(sess) {
  if (sess && sess.vars && sess.vars.HOSTNAME) return sess.vars.HOSTNAME;
  var data = entRead('/etc/hostname');
  if (data) return dec(data).trim() || 'mousekernel';
  return 'mousekernel';
}
function entProcUser(proc) {
  if (proc.user) return proc.user;
  if (proc.uid != null) return entUserName(proc.uid);
  return 'root';
}
entReg('ps', function (args, sess, io) {
  var usage = 'Usage: ps [OPTION]...\n' +
    'Report a snapshot of current processes.\n' +
    '  aux  BSD style  -ef  full format  -e, -A  all processes\n' +
    '  -f  full listing  -l  long  -o COLUMNS  pid,ppid,user,%cpu,%mem,\n' +
    '      vsz,rss,tty,stat,start,time,comm,args  -p PID,...  -u USER\n' +
    '      --forest  tree view';
  if (args.indexOf('--help') >= 0) { io.write(usage + '\n'); return 0; }
  var style = 'default', cols = null, pids = null, userFilter = null;
  var forest = false;
  for (var i = 0; i < args.length; i++) {
    var a = String(args[i]);
    if (a === 'aux' || a === 'ax' || a === 'au') style = 'aux';
    else if (a === '--forest') forest = true;
    else if (a === '-o') cols = String(args[++i]).split(',');
    else if (a.indexOf('-o') === 0) cols = a.slice(2).split(',');
    else if (a === '-p') pids = String(args[++i]).split(',').map(Number);
    else if (a === '-u') userFilter = String(args[++i]);
    else if (/^-[a-zA-Z]+$/.test(a)) {
      if (a.indexOf('f') >= 0) style = 'ef';
      else if (a.indexOf('l') >= 0) style = 'long';
      else if (a.indexOf('e') >= 0 || a.indexOf('A') >= 0) style = 'all';
      else if (a.indexOf('u') >= 0) style = 'aux';
      var unknown = a.slice(1).split('').filter(function (c) {
        return 'efAlu'.indexOf(c) < 0;
      });
      if (unknown.length) {
        io.writeErr("ps: invalid option -- '" + unknown[0] + "'\n");
        return 1;
      }
    } else {
      io.writeErr('ps: unsupported argument: ' + a + '\n');
      return 1;
    }
  }
  var list = (typeof processes !== 'undefined' ? processes : []).slice();
  if (pids) list = list.filter(function (p) { return pids.indexOf(p.pid) >= 0; });
  if (userFilter) {
    list = list.filter(function (p) { return entProcUser(p) === userFilter; });
  }
  function cpuTime(p) {
    var secs = Math.max(0, Math.floor((typeof nowSec === 'function' ? nowSec() : 0) -
                                      (p.start || 0)));
    return Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
  }
  function field(p, col, depth) {
    switch (col) {
      case 'pid': return String(p.pid);
      case 'ppid': return String(p.ppid || 0);
      case 'user': case 'ruser': return entProcUser(p);
      case 'uid': return String(p.uid == null ? 0 : p.uid);
      case '%cpu': case 'pcpu': return (p.cpu || 0).toFixed(1);
      case '%mem': case 'pmem': return (p.mem || 1.0).toFixed(1);
      case 'vsz': return String(p.vsz || 4096);
      case 'rss': return String(p.rss || 1024);
      case 'tty': return p.tty || 'ttyAMA0';
      case 'stat': case 's': return p.state || 'S';
      case 'start': case 'stime': return '00:00';
      case 'time': return cpuTime(p);
      case 'comm': case 'cmd': case 'command': case 'args':
        return (forest && depth ? ' \\_ ' : '') + (p.cmd || p.args || p.name);
      case 'ni': return String(p.nice || 0);
      case 'pri': return '20';
      default: return '';
    }
  }
  if (cols) {
    io.write(cols.map(function (c) { return c.toUpperCase(); }).join(' ') + '\n');
    list.forEach(function (p) {
      io.write(cols.map(function (c) { return field(p, c.trim(), 0); }).join(' ') + '\n');
    });
    return 0;
  }
  if (style === 'aux') {
    io.write('USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND\n');
    list.forEach(function (p) {
      io.write(entPad(entProcUser(p), 8, true) + ' ' + entPad(p.pid, 5) + ' ' +
        entPad(field(p, '%cpu'), 4) + ' ' + entPad(field(p, '%mem'), 4) + ' ' +
        entPad(field(p, 'vsz'), 6) + ' ' + entPad(field(p, 'rss'), 5) + ' ' +
        entPad(field(p, 'tty'), 8, true) + ' ' + entPad(field(p, 'stat'), 4, true) +
        ' 00:00   ' + cpuTime(p) + ' ' + (p.cmd || p.name) + '\n');
    });
  } else if (style === 'ef') {
    io.write('UID        PID  PPID  C STIME TTY          TIME CMD\n');
    var ordered = list;
    if (forest) {
      ordered = [];
      (function walk(ppid, depth) {
        list.filter(function (p) { return (p.ppid || 0) === ppid; })
          .forEach(function (p) {
            p._depth = depth;
            ordered.push(p);
            walk(p.pid, depth + 1);
          });
      })(0, 0);
      list.forEach(function (p) {
        if (ordered.indexOf(p) < 0) ordered.push(p);
      });
    }
    ordered.forEach(function (p) {
      io.write(entPad(entProcUser(p), 8, true) + ' ' + entPad(p.pid, 5) + ' ' +
        entPad(p.ppid || 0, 5) + '  0 00:00 ' + entPad(field(p, 'tty'), 8, true) +
        '  00:00:00 ' + (forest && p._depth ? ' \\_ '.repeat(1) : '') +
        (p.cmd || p.name) + '\n');
    });
  } else if (style === 'long') {
    io.write('F S   UID   PID  PPID  C PRI  NI ADDR SZ WCHAN  TTY          TIME CMD\n');
    list.forEach(function (p) {
      io.write('4 ' + field(p, 'stat') + ' ' + entPad(p.uid || 0, 5) + ' ' +
        entPad(p.pid, 5) + ' ' + entPad(p.ppid || 0, 5) +
        '  0  20   0 -  1024 -      ' + entPad(field(p, 'tty'), 8, true) +
        '  00:00:00 ' + p.name + '\n');
    });
  } else {
    io.write('  PID TTY          TIME CMD\n');
    list.forEach(function (p) {
      io.write(entPad(p.pid, 5) + ' ' + entPad(field(p, 'tty'), 8, true) +
               '  00:00:00 ' + p.name + '\n');
    });
  }
  return 0;
}, true);
entReg('top', async function (args, sess, io) {
  var usage = 'Usage: top [OPTION]...\n' +
    'Display processes and memory. q quits in interactive mode.\n' +
    '  -b, --batch  -n N, --iterations=N  -d SECONDS, --delay=SECONDS\n' +
    '  -p PID  only this process';
  var p = entArgs('top', args, io, usage, {
    bool: 'bH', val: 'ndp',
    long: { batch: 'b', iterations: 'n', delay: 'd' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var batch = !!p.opts.b || !io.tty;
  var rounds = p.opts.n ? Math.max(1, Number(entOptVal(p.opts, 'n')) || 1)
                        : batch ? 1 : 0;
  var delay = Math.max(0.1, Number(entOptVal(p.opts, 'd', 1)) || 1);
  var onlyPid = p.opts.p ? Number(entOptVal(p.opts, 'p')) : null;
  var done = 0;
  while (true) {
    if (!batch && typeof terminal !== 'undefined' && terminal) terminal.clear();
    if (onlyPid == null && typeof topText === 'function') io.write(topText());
    else {
      var list = (typeof processes !== 'undefined' ? processes : [])
        .filter(function (x) { return onlyPid == null || x.pid === onlyPid; });
      io.write('top - up ' + Math.floor(typeof nowSec === 'function' ? nowSec() : 0) +
               ' sec,  1 user,  load average: 0.00, 0.00, 0.00\n' +
               'Tasks: ' + list.length + ' total,   1 running\n\n' +
               '  PID USER      PR  NI    VIRT    RES  %CPU  %MEM     TIME+ COMMAND\n');
      list.forEach(function (x) {
        io.write(entPad(x.pid, 5) + ' ' + entPad(entProcUser(x), 8, true) +
                 '  20   0    4096   1024   0.0   1.0   0:00.00 ' + x.name + '\n');
      });
    }
    done++;
    if (batch || (rounds && done >= rounds)) break;
    var key = await entReadKey(io, delay * 1000);
    if (key === 'q' || key === 'Q' || key === '\x1b' || key === '\x03') break;
  }
  return 0;
});
var ENT_SIGNALS = ['HUP', 'INT', 'QUIT', 'ILL', 'TRAP', 'ABRT', 'BUS', 'FPE',
  'KILL', 'USR1', 'SEGV', 'USR2', 'PIPE', 'ALRM', 'TERM', 'STKFLT', 'CHLD',
  'CONT', 'STOP', 'TSTP', 'TTIN', 'TTOU', 'URG', 'XCPU', 'XFSZ', 'VTALRM',
  'PROF', 'WINCH', 'IO', 'PWR', 'SYS'];
entReg('kill', function (args, sess, io) {
  var usage = 'Usage: kill [OPTION]... PID...\n' +
    'Send a signal to processes (default TERM).\n' +
    '  -l [SIGNAL]  list signal names, or name for a number/exit status\n' +
    '  -s SIGNAL, --signal=SIGNAL  -SIGNAL  -9  -KILL  %JOB';
  if (args.indexOf('--help') >= 0) { io.write(usage + '\n'); return 0; }
  var signal = 'TERM', targets = [], list = false;
  for (var i = 0; i < args.length; i++) {
    var a = String(args[i]);
    if (a === '-l' || a === '--list') list = true;
    else if (a === '-s' || a === '--signal') signal = String(args[++i] || '');
    else if (a.indexOf('--signal=') === 0) signal = a.slice(9);
    else if (/^-[A-Za-z]+$/.test(a) && a !== '-') {
      signal = a.slice(1).toUpperCase().replace(/^SIG/, '');
    } else if (/^-\d+$/.test(a) && targets.length === 0 && !list) {
      signal = a.slice(1);
    } else targets.push(a);
  }
  function signalNumber(name) {
    name = String(name).toUpperCase().replace(/^SIG/, '');
    if (/^\d+$/.test(name)) return Number(name);
    var idx = ENT_SIGNALS.indexOf(name);
    return idx >= 0 ? idx + 1 : null;
  }
  if (list) {
    if (!targets.length) {
      io.write(ENT_SIGNALS.map(function (s, idx) {
        return (idx + 1) + ') SIG' + s;
      }).join(' ') + '\n');
      return 0;
    }
    var code = 0;
    targets.forEach(function (t) {
      var n = Number(t);
      if (n > 128) n -= 128;
      if (n >= 1 && n <= ENT_SIGNALS.length) io.write(ENT_SIGNALS[n - 1] + '\n');
      else { io.writeErr('kill: ' + t + ': invalid signal\n'); code = 1; }
    });
    return code;
  }
  var sigNum = signalNumber(signal);
  if (sigNum == null || sigNum < 0 || sigNum > 31) {
    io.writeErr('kill: ' + signal + ': invalid signal specification\n');
    return 1;
  }
  var sigName = sigNum === 0 ? '0' : ENT_SIGNALS[sigNum - 1];
  if (!targets.length) { io.writeErr('kill: missing operand\n'); return 1; }
  var rc = 0, uid = entSessUid(sess);
  targets.forEach(function (t) {
    var pid = null;
    if (t.charAt(0) === '%') {
      var jobNo = t.slice(1);
      var jobs = sess.jobs;
      var job = Array.isArray(jobs) ? jobs[Number(jobNo) - 1]
        : jobs && typeof jobs === 'object' ? jobs[jobNo] : null;
      pid = job ? (typeof job === 'number' ? job : job.pid) : null;
      if (pid == null) {
        io.writeErr('kill: ' + t + ': no such job\n');
        rc = 1; return;
      }
    } else pid = Number(t);
    var list2 = typeof processes !== 'undefined' ? processes : [];
    var proc = list2.filter(function (x) { return x.pid === pid; })[0];
    if (!proc) {
      io.writeErr('kill: (' + pid + ') - No such process\n');
      rc = 1; return;
    }
    if (sigNum === 0) return;
    if (pid === 1) {
      io.writeErr('kill: (1) - Operation not permitted (init)\n');
      rc = 1; return;
    }
    if (uid !== 0 && proc.uid != null && proc.uid !== uid) {
      io.writeErr('kill: (' + pid + ') - Operation not permitted\n');
      rc = 1; return;
    }
    proc.signal = sigName;
    if (sigName === 'STOP' || sigName === 'TSTP') proc.state = 'T';
    else if (sigName === 'CONT') proc.state = 'S';
    else if (['TERM', 'KILL', 'HUP', 'INT', 'QUIT'].indexOf(sigName) >= 0 &&
             pid !== 2) {
      var idx = list2.indexOf(proc);
      if (idx >= 0) list2.splice(idx, 1);
    }
  });
  return rc;
}, true);
entReg('env', async function (args, sess, io) {
  var usage = 'Usage: env [OPTION]... [-] [NAME=VALUE]... [COMMAND [ARG]...]\n' +
    'Run COMMAND in a modified environment, or print the environment.\n' +
    '  -i, --ignore-environment  start with an empty environment\n' +
    '  -u NAME, --unset=NAME  remove NAME  -0, --null  NUL-separated';
  var ignore = false, unset = [], nullSep = false, i = 0;
  while (i < args.length) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a === '-' || a === '-i' || a === '--ignore-environment') ignore = true;
    else if (a === '-0' || a === '--null') nullSep = true;
    else if (a === '-u' || a === '--unset') unset.push(String(args[++i]));
    else if (a.indexOf('--unset=') === 0) unset.push(a.slice(8));
    else if (a.indexOf('-u') === 0 && a.length > 2) unset.push(a.slice(2));
    else if (a === '--') { i++; break; }
    else break;
    i++;
  }
  var assigns = [];
  while (i < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[i])) {
    assigns.push(args[i++]);
  }
  var command = args.slice(i);
  var saved = {};
  Object.keys(sess.vars).forEach(function (k) { saved[k] = sess.vars[k]; });
  if (ignore) sess.vars = {};
  unset.forEach(function (k) { delete sess.vars[k]; });
  assigns.forEach(function (a) {
    var eq = a.indexOf('=');
    sess.vars[a.slice(0, eq)] = a.slice(eq + 1);
  });
  try {
    if (!command.length) {
      var keys = Object.keys(sess.vars).sort();
      keys.forEach(function (k) {
        io.write(k + '=' + sess.vars[k] + (nullSep ? '\0' : '\n'));
      });
      return 0;
    }
    return await entRunArgv(command, sess, io);
  } finally {
    sess.vars = saved;
  }
}, true);
entReg('printenv', function (args, sess, io) {
  var usage = 'Usage: printenv [OPTION]... [VARIABLE]...\n' +
    'Print environment variables.  -0, --null  NUL-separated';
  var p = entArgs('printenv', args, io, usage, {
    bool: '0', long: { null: '0' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) {
    Object.keys(sess.vars).sort().forEach(function (k) {
      io.write(k + '=' + sess.vars[k] + (p.opts['0'] ? '\0' : '\n'));
    });
    return 0;
  }
  var code = 0;
  p.pos.forEach(function (name) {
    if (sess.vars[name] == null) code = 1;
    else io.write(sess.vars[name] + (p.opts['0'] ? '\0' : '\n'));
  });
  return code;
}, true);
function entFindInPath(name, sess) {
  var dirs = String(sess.vars.PATH || '/bin:/sbin').split(':').filter(Boolean);
  var found = [];
  dirs.forEach(function (dir) {
    var p = normPath(dir + '/' + name, sess.cwd);
    var st = entStat(p);
    if (st && st.type === 'file' && (st.mode & 0o111)) found.push(p);
  });
  if (!found.length && PROGRAMS[name]) {
    var inSbin = typeof SBIN_PROGRAMS !== 'undefined' &&
      SBIN_PROGRAMS.indexOf(name) >= 0;
    found.push((inSbin ? '/sbin/' : '/bin/') + name);
  }
  return found;
}
entReg('which', function (args, sess, io) {
  var usage = 'Usage: which [OPTION]... COMMAND...\n' +
    'Locate a command in PATH.  -a, --all  print all matches';
  var p = entArgs('which', args, io, usage, {
    bool: 'a', long: { all: 'a' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) return 1;
  var code = 0;
  p.pos.forEach(function (name) {
    if (name.indexOf('/') >= 0) {
      var st = entStat(name, sess.cwd);
      if (st && st.type === 'file' && (st.mode & 0o111)) io.write(name + '\n');
      else code = 1;
      return;
    }
    var found = entFindInPath(name, sess);
    if (!found.length) { code = 1; return; }
    (p.opts.a ? found : found.slice(0, 1)).forEach(function (f) {
      io.write(f + '\n');
    });
  });
  return code;
}, true);
entReg('type', function (args, sess, io) {
  var usage = 'Usage: type [OPTION]... NAME...\n' +
    'Describe how NAME would be interpreted as a command.\n' +
    '  -a  all locations  -t  print type word only  -P  force PATH search';
  var p = entArgs('type', args, io, usage, { bool: 'atP' });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) return 1;
  var keywords = ['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until',
                  'do', 'done', 'case', 'esac', 'function', '{', '}', '!'];
  var code = 0;
  p.pos.forEach(function (name) {
    var descriptions = [];
    if (sess.aliases && sess.aliases[name]) {
      descriptions.push({ kind: 'alias',
        text: name + " is aliased to `" + sess.aliases[name] + "'" });
    }
    if (keywords.indexOf(name) >= 0) {
      descriptions.push({ kind: 'keyword', text: name + ' is a shell keyword' });
    }
    if (sess.functions && sess.functions[name]) {
      descriptions.push({ kind: 'function', text: name + ' is a function' });
    }
    if (!p.opts.P && typeof BUILTINS !== 'undefined' && BUILTINS[name]) {
      descriptions.push({ kind: 'builtin', text: name + ' is a shell builtin' });
    }
    entFindInPath(name, sess).forEach(function (f) {
      descriptions.push({ kind: 'file', text: name + ' is ' + f });
    });
    if (!descriptions.length) {
      io.writeErr('sh: type: ' + name + ': not found\n');
      code = 1; return;
    }
    if (p.opts.t) {
      io.write(descriptions[0].kind + '\n');
      return;
    }
    (p.opts.a ? descriptions : descriptions.slice(0, 1)).forEach(function (d) {
      io.write(d.text + '\n');
    });
  });
  return code;
}, true);
entReg('id', function (args, sess, io) {
  var usage = 'Usage: id [OPTION]... [USER]\n' +
    'Print user and group identity.\n' +
    '  -u, --user  -g, --group  -G, --groups  -n, --name';
  var p = entArgs('id', args, io, usage, {
    bool: 'ugGn',
    long: { user: 'u', group: 'g', groups: 'G', name: 'n' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var user;
  if (p.pos.length) {
    user = entLookupUser(p.pos[0]);
    if (!user || (!/^\d+$/.test(p.pos[0]) && user.name !== p.pos[0])) {
      io.writeErr('id: ' + p.pos[0] + ': no such user\n');
      return 1;
    }
  } else user = entSessUser(sess);
  var gids = p.pos.length
    ? entSessGids({ uid: user.uid, user: user.name, vars: {} })
    : entSessGids(sess);
  if (p.opts.u) {
    io.write((p.opts.n ? user.name : user.uid) + '\n');
  } else if (p.opts.g) {
    io.write((p.opts.n ? entGroupName(gids[0]) : gids[0]) + '\n');
  } else if (p.opts.G) {
    io.write(gids.map(function (g) {
      return p.opts.n ? entGroupName(g) : g;
    }).join(' ') + '\n');
  } else {
    io.write('uid=' + user.uid + '(' + user.name + ') gid=' + gids[0] + '(' +
             entGroupName(gids[0]) + ') groups=' +
             gids.map(function (g) { return g + '(' + entGroupName(g) + ')'; })
               .join(',') + '\n');
  }
  return 0;
}, true);
entReg('whoami', function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('Usage: whoami\nPrint the user name of the current user.\n');
    return 0;
  }
  if (args.length) {
    io.writeErr('whoami: extra operand\n');
    return 1;
  }
  io.write(entSessUser(sess).name + '\n');
  return 0;
}, true);
entReg('groups', function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('Usage: groups [USER]\nPrint group memberships.\n');
    return 0;
  }
  var user = args.length ? entLookupUser(args[0]) : entSessUser(sess);
  if (!user || (args.length && !/^\d+$/.test(args[0]) && user.name !== args[0])) {
    io.writeErr('groups: ' + args[0] + ': no such user\n');
    return 1;
  }
  var gids = args.length ? entSessGids({ uid: user.uid, user: user.name, vars: {} })
                         : entSessGids(sess);
  io.write((args.length ? user.name + ' : ' : '') +
           gids.map(entGroupName).join(' ') + '\n');
  return 0;
});
entReg('hostname', function (args, sess, io) {
  var usage = 'Usage: hostname [OPTION]... [NAME]\n' +
    'Show or set the system host name (setting needs root).\n' +
    '  -s, --short  -f, --fqdn  -i, --ip-address (no network here)';
  var p = entArgs('hostname', args, io, usage, {
    bool: 'sfi', long: { short: 's', fqdn: 'f', 'ip-address': 'i' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (p.opts.i) {
    io.writeErr('hostname: no network interfaces in this kernel\n');
    return 1;
  }
  if (p.pos.length) {
    if (entSessUid(sess) !== 0) {
      io.writeErr('hostname: you must be root to change the host name\n');
      return 1;
    }
    sess.vars.HOSTNAME = p.pos[0];
    entWriteFile('hostname', '/etc/hostname', p.pos[0] + '\n', sess, io);
    return 0;
  }
  var name = entHostname(sess);
  io.write((p.opts.s ? name.split('.')[0] : name) + '\n');
  return 0;
}, true);
entReg('uname', function (args, sess, io) {
  var usage = 'Usage: uname [OPTION]...\n' +
    'Print system information.\n' +
    '  -a, --all  -s, --kernel-name  -n, --nodename  -r, --kernel-release\n' +
    '  -v, --kernel-version  -m, --machine  -p, --processor  -o, --operating-system';
  var p = entArgs('uname', args, io, usage, {
    bool: 'asnrvmpo i'.replace(/ /g, ''),
    long: { all: 'a', 'kernel-name': 's', nodename: 'n',
            'kernel-release': 'r', 'kernel-version': 'v', machine: 'm',
            processor: 'p', 'operating-system': 'o' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var release = typeof KERNEL_RELEASE !== 'undefined' ? KERNEL_RELEASE
                                                      : '7.4.0-mouse';
  var fields = { s: 'MouseKernel', n: entHostname(sess), r: release,
                 v: '#1 SMP PREEMPT', m: 'js', p: 'js', i: 'js',
                 o: 'MouseKernel' };
  if (p.opts.a) {
    io.write([fields.s, fields.n, fields.r, fields.v, fields.m, fields.o]
      .join(' ') + '\n');
    return 0;
  }
  var picked = ['s', 'n', 'r', 'v', 'm', 'p', 'i', 'o']
    .filter(function (k) { return p.opts[k]; });
  if (!picked.length) picked = ['s'];
  io.write(picked.map(function (k) { return fields[k]; }).join(' ') + '\n');
  return 0;
}, true);
entReg('free', function (args, sess, io) {
  var usage = 'Usage: free [OPTION]...\n' +
    'Display amount of free and used memory.\n' +
    '  -h, --human  -b, --bytes  -k, --kibi  -m, --mebi  -g, --gibi\n' +
    '  -t, --total  -s N, --seconds=N  repeat  -c N, --count=N';
  var p = entArgs('free', args, io, usage, {
    bool: 'hbkmgt', val: 'sc',
    long: { human: 'h', bytes: 'b', kibi: 'k', mebi: 'm', gibi: 'g',
            total: 't', seconds: 's', count: 'c' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  return (async function () {
    var total = typeof RAM_BYTES !== 'undefined' ? RAM_BYTES : 97 * 1048576;
    var used = Math.floor(total * 0.22);
    var available = total - Math.floor(used / 2);
    var free = total - used;
    function fmt(n) {
      if (p.opts.h) return entHuman(n);
      if (p.opts.b) return String(n);
      if (p.opts.m) return String(Math.floor(n / 1048576));
      if (p.opts.g) return String(Math.floor(n / 1073741824));
      return String(Math.floor(n / 1024));
    }
    var rounds = p.opts.c ? Number(entOptVal(p.opts, 'c')) : 1;
    var delay = p.opts.s ? Number(entOptVal(p.opts, 's')) : 0;
    if (delay && !p.opts.c) rounds = 1;
    for (var i = 0; i < rounds; i++) {
      io.write(entPad('', 14) + entPad('total', 11) + entPad('used', 11) +
               entPad('free', 11) + entPad('shared', 11) +
               entPad('buff/cache', 11) + entPad('available', 11) + '\n');
      io.write(entPad('Mem:', 14, true) + entPad(fmt(total), 11) +
               entPad(fmt(used), 11) + entPad(fmt(free), 11) +
               entPad(fmt(0), 11) + entPad(fmt(0), 11) +
               entPad(fmt(available), 11) + '\n');
      io.write(entPad('Swap:', 14, true) + entPad(fmt(0), 11) +
               entPad(fmt(0), 11) + entPad(fmt(0), 11) + '\n');
      if (p.opts.t) {
        io.write(entPad('Total:', 14, true) + entPad(fmt(total), 11) +
                 entPad(fmt(used), 11) + entPad(fmt(free), 11) + '\n');
      }
      if (i + 1 < rounds && delay) await sleepMs(delay * 1000);
    }
    return 0;
  })();
}, true);
entReg('uptime', function (args, sess, io) {
  var usage = 'Usage: uptime [OPTION]...\n' +
    'Tell how long the system has been running.\n' +
    '  -p, --pretty  -s, --since';
  var p = entArgs('uptime', args, io, usage, {
    bool: 'ps', long: { pretty: 'p', since: 's' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var up = typeof nowSec === 'function' ? nowSec() : 0;
  if (p.opts.s) {
    io.write(entStrftime('%F %T', new Date(Date.now() - up * 1000), false) + '\n');
    return 0;
  }
  var days = Math.floor(up / 86400);
  var hours = Math.floor(up % 86400 / 3600);
  var mins = Math.floor(up % 3600 / 60);
  if (p.opts.p) {
    var parts = [];
    if (days) parts.push(days + (days === 1 ? ' day' : ' days'));
    if (hours) parts.push(hours + (hours === 1 ? ' hour' : ' hours'));
    parts.push(mins + (mins === 1 ? ' minute' : ' minutes'));
    io.write('up ' + parts.join(', ') + '\n');
    return 0;
  }
  var upText = days ? days + ' day' + (days === 1 ? '' : 's') + ', ' +
                      hours + ':' + String(mins).padStart(2, '0')
                    : hours + ':' + String(mins).padStart(2, '0');
  io.write(' ' + entStrftime('%T', new Date(), false) + ' up ' + upText +
           ',  1 user,  load average: 0.00, 0.00, 0.00\n');
  return 0;
});
entReg('dmesg', function (args, sess, io) {
  var usage = 'Usage: dmesg [OPTION]...\n' +
    'Print the kernel ring buffer (boot log plus audit entries).\n' +
    '  -T, --ctime  human-readable timestamps  -c, --clear  clear audit log\n' +
    '  -l LEVEL  filter audit entries containing LEVEL';
  var p = entArgs('dmesg', args, io, usage, {
    bool: 'Tc', val: 'l',
    long: { ctime: 'T', clear: 'c', level: 'l' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var text = typeof bootLog === 'function' ? bootLog() : '';
  var audit = null;
  try {
    audit = typeof AUDIT_LOG !== 'undefined' ? AUDIT_LOG
      : typeof auditLog !== 'undefined' ? auditLog : null;
  } catch (e) { audit = null; }
  if (Array.isArray(audit)) {
    audit.forEach(function (entry) {
      var line = typeof entry === 'string' ? entry
        : '[' + (entry.time || '') + '] audit: ' + (entry.msg || entry.message || '');
      if (p.opts.l && line.indexOf(entOptVal(p.opts, 'l')) < 0) return;
      text += line + '\n';
    });
    if (p.opts.c) {
      if (entSessUid(sess) !== 0) {
        io.writeErr('dmesg: clear requires root\n');
        return 1;
      }
      audit.length = 0;
    }
  }
  if (p.opts.T) {
    var bootMs = Date.now() - (typeof nowSec === 'function' ? nowSec() * 1000 : 0);
    text = text.replace(/^\[\s*([0-9.]+)\]/gm, function (_m, secs) {
      return '[' + entStrftime('%a %b %e %T %Y',
        new Date(bootMs + Number(secs) * 1000), false) + ']';
    });
  }
  io.write(text);
  return 0;
}, true);
var ENT_BASE_FSCK = typeof PROGRAMS !== 'undefined' ? PROGRAMS.fsck : null;
entReg('fsck', function (args, sess, io) {
  var usage = 'Usage: fsck [OPTION]... [DEVICE]\n' +
    'Check a partition (base behaviour), or with --vfs check VFS\n' +
    'metadata: orphan parents, mode sanity, ownership, link targets.\n' +
    '  --vfs  check the in-memory VFS  -y  repair what can be repaired\n' +
    '  -n  report only  --prune-broken  with -y, remove broken links';
  if (args.indexOf('--help') >= 0) { io.write(usage + '\n'); return 0; }
  if (args.indexOf('--vfs') < 0) {
    if (ENT_BASE_FSCK) return ENT_BASE_FSCK(args, sess, io);
    io.writeErr('fsck: no partition checker in this build\n');
    return 1;
  }
  var repair = args.indexOf('-y') >= 0 || args.indexOf('--repair') >= 0;
  var pruneBroken = args.indexOf('--prune-broken') >= 0;
  var problems = 0, repaired = 0, files = 0, dirs = 0, links = 0, bytes = 0;
  var knownUids = entUserList().map(function (u) { return u.uid; });
  var knownGids = entGroupList().map(function (g) { return g.gid; });
  var paths = Array.from(vfs.keys()).sort();
  paths.forEach(function (path) {
    var n = vfs.get(path);
    if (!n) return;
    if (n.type === 'file') { files++; bytes += toBytes(n.content).length; }
    else if (n.type === 'dir') dirs++;
    else if (n.type === 'link') links++;
    if (path !== '/') {
      var parent = entLstat(parentPath(path));
      if (!parent) {
        io.write('fsck: ' + path + ': orphan, parent ' + parentPath(path) +
                 ' missing\n');
        problems++;
        if (repair) {
          var cur = '';
          parentPath(path).split('/').filter(Boolean).forEach(function (seg) {
            cur += '/' + seg;
            if (!entLstat(cur)) vfsMkdir(cur, '/');
          });
          repaired++;
        }
      } else if (parent.type !== 'dir') {
        io.write('fsck: ' + path + ': parent is not a directory\n');
        problems++;
      }
    }
    if (n.mode == null || n.mode < 0 || n.mode > 0o7777) {
      io.write('fsck: ' + path + ': insane mode ' + n.mode + '\n');
      problems++;
      if (repair) { n.mode = n.type === 'dir' ? 0o755 : 0o644; repaired++; }
    }
    if (knownUids.indexOf(n.uid || 0) < 0) {
      io.write('fsck: ' + path + ': unknown uid ' + n.uid + '\n');
      problems++;
      if (repair) { n.uid = 0; repaired++; }
    }
    if (knownGids.indexOf(n.gid || 0) < 0) {
      io.write('fsck: ' + path + ': unknown gid ' + n.gid + '\n');
      problems++;
      if (repair) { n.gid = 0; repaired++; }
    }
    if (n.type === 'link') {
      var resolved = resolveLink(path);
      if (!resolved) {
        io.write('fsck: ' + path + ': symlink loop -> ' + n.content + '\n');
        problems++;
        if (repair && pruneBroken) { entRemoveRaw(path); repaired++; }
      } else if (!entLstat(resolved)) {
        io.write('fsck: ' + path + ': broken symlink -> ' + n.content + '\n');
        problems++;
        if (repair && pruneBroken) { entRemoveRaw(path); repaired++; }
      }
    }
    if (n.type === 'file' && n.content == null) {
      io.write('fsck: ' + path + ': null content\n');
      problems++;
      if (repair) { n.content = ''; repaired++; }
    }
  });
  io.write('fsck --vfs: ' + files + ' files, ' + dirs + ' directories, ' +
           links + ' symlinks, ' + bytes + ' bytes\n');
  if (!problems) {
    io.write('fsck --vfs: clean\n');
    return 0;
  }
  io.write('fsck --vfs: ' + problems + ' problem(s)' +
           (repair ? ', ' + repaired + ' repaired' : ' (rerun with -y to repair)') +
           '\n');
  if (repair && typeof scheduleRootSave === 'function') scheduleRootSave();
  return repair && repaired >= problems ? 0 : 1;
});
entReg('clear', function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('Usage: clear\nClear the terminal screen.\n');
    return 0;
  }
  if (io.tty && io.term && io.term.clear) io.term.clear();
  else if (io.tty && typeof terminal !== 'undefined' && terminal) terminal.clear();
  else io.write('\x1b[H\x1b[2J');
  return 0;
}, true);
entReg('reset', function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('Usage: reset\nReset terminal modes and clear the screen.\n');
    return 0;
  }
  io.write('\x1bc\x1b[H\x1b[2J');
  return 0;
});
entReg('logname', function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('Usage: logname\nPrint the login name.\n');
    return 0;
  }
  io.write((sess.vars.LOGNAME || entSessUser(sess).name) + '\n');
  return 0;
});
entReg('tty', function (args, sess, io) {
  var usage = 'Usage: tty [OPTION]...\nPrint the file name of the terminal.\n' +
    '  -s, --silent  print nothing, exit status only';
  var p = entArgs('tty', args, io, usage, { bool: 's', long: { silent: 's' } });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (io.tty) {
    if (!p.opts.s) io.write('/dev/ttyAMA0\n');
    return 0;
  }
  if (!p.opts.s) io.write('not a tty\n');
  return 1;
});
entReg('true', function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('Usage: true\nDo nothing, successfully.\n');
  }
  return 0;
}, true);
entReg('false', function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('Usage: false\nDo nothing, unsuccessfully.\n');
    return 0;
  }
  return 1;
}, true);
entReg('sleep', async function (args, sess, io) {
  var usage = 'Usage: sleep NUMBER[SUFFIX]...\n' +
    'Pause for NUMBER seconds. SUFFIX: s seconds, m minutes, h hours, d days.';
  if (args.indexOf('--help') >= 0) { io.write(usage + '\n'); return 0; }
  if (!args.length) { io.writeErr('sleep: missing operand\n'); return 1; }
  var total = 0;
  for (var i = 0; i < args.length; i++) {
    var m = String(args[i]).match(/^([0-9]*\.?[0-9]+)([smhd]?)$/);
    if (!m) {
      io.writeErr('sleep: invalid time interval: ' + args[i] + '\n');
      return 1;
    }
    total += Number(m[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]]);
  }
  await sleepMs(Math.min(total, 86400) * 1000);
  return 0;
}, true);
entReg('timeout', async function (args, sess, io) {
  var usage = 'Usage: timeout [OPTION]... DURATION COMMAND [ARG]...\n' +
    'Run COMMAND, stopping after DURATION (s/m/h/d suffix).\n' +
    '  -s SIGNAL, --signal=SIGNAL  -k DUR, --kill-after=DUR (accepted)\n' +
    '  --preserve-status  exit with COMMAND status even on timeout\n' +
    'Note: JS already running cannot be forcibly stopped; late output\n' +
    'is muted and timeout returns 124.';
  var signal = 'TERM', preserve = false, i = 0;
  while (i < args.length) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a === '-s' || a === '--signal') signal = String(args[++i]);
    else if (a.indexOf('--signal=') === 0) signal = a.slice(9);
    else if (a === '-k' || a === '--kill-after') i++;
    else if (a.indexOf('--kill-after=') === 0) { /* accepted */ }
    else if (a === '--preserve-status') preserve = true;
    else if (a === '--foreground') { /* accepted */ }
    else if (a.charAt(0) === '-' && a !== '-') {
      io.writeErr("timeout: invalid option -- '" + a.charAt(1) + "'\n");
      return 125;
    } else break;
    i++;
  }
  if (i >= args.length - 0 || !args[i] || !args[i + 1]) {
    io.writeErr('timeout: missing operand\n');
    return 125;
  }
  var m = String(args[i]).match(/^([0-9]*\.?[0-9]+)([smhd]?)$/);
  if (!m) {
    io.writeErr('timeout: invalid time interval: ' + args[i] + '\n');
    return 125;
  }
  var seconds = Number(m[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]]);
  var command = args.slice(i + 1);
  var muted = false;
  var io2 = { stdin: io.stdin, tty: io.tty,
              write: function (s) { if (!muted) io.write(s); },
              writeErr: function (s) { if (!muted) io.writeErr(s); },
              readKey: io.readKey, term: io.term };
  var runPromise = entRunArgv(command, sess, io2);
  var timer = sleepMs(seconds * 1000).then(function () { return 'timeout'; });
  var result = await Promise.race([
    runPromise.then(function (code) { return { code: code }; }),
    timer
  ]);
  if (result === 'timeout') {
    muted = true;
    if (preserve) {
      var sigIdx = ENT_SIGNALS.indexOf(String(signal).toUpperCase()
        .replace(/^SIG/, ''));
      return 128 + (sigIdx >= 0 ? sigIdx + 1 : 15);
    }
    return 124;
  }
  return result.code;
});
entReg('tree', function (args, sess, io) {
  var usage = 'Usage: tree [OPTION]... [DIRECTORY]...\n' +
    'List contents of directories in a tree-like format.\n' +
    '  -L LEVEL  max depth  -a  all files  -d  directories only\n' +
    '  -f  full paths  -h  human sizes  --noreport';
  var p = entArgs('tree', args, io, usage, {
    bool: 'adf h'.replace(/ /g, ''), val: 'L',
    long: { noreport: '!noreport' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var maxDepth = p.opts.L ? Number(entOptVal(p.opts, 'L')) : Infinity;
  var targets = p.pos.length ? p.pos : ['.'];
  var code = 0, dirCount = 0, fileCount = 0;
  function render(display, abs, prefix, depth) {
    var names = (entListNames(abs) || []).filter(function (name) {
      if (!p.opts.a && name.charAt(0) === '.') return false;
      if (p.opts.d) {
        var st = entStat((abs === '/' ? '' : abs) + '/' + name);
        return st && st.type === 'dir';
      }
      return true;
    });
    names.forEach(function (name, idx) {
      var childAbs = (abs === '/' ? '' : abs) + '/' + name;
      var lst = entLstat(childAbs), st = entStat(childAbs);
      var last = idx === names.length - 1;
      var label = p.opts.f ? entJoinDisplay(display, name) : name;
      if (lst.type === 'link') label += ' -> ' + lst.target;
      if (p.opts.h && lst.type === 'file') label += ' [' + entHuman(lst.size) + ']';
      io.write(prefix + (last ? '└── ' : '├── ') + label + '\n');
      if (st && st.type === 'dir') {
        dirCount++;
        if (depth < maxDepth && lst.type !== 'link' && !entIsVirtual(childAbs)) {
          render(entJoinDisplay(display, name), childAbs,
                 prefix + (last ? '    ' : '│   '), depth + 1);
        }
      } else fileCount++;
    });
  }
  targets.forEach(function (t) {
    var abs = normPath(t, sess.cwd);
    var st = entStat(abs);
    if (!st) {
      io.writeErr('tree: ' + t + ': No such file or directory\n');
      code = 1; return;
    }
    io.write(t + '\n');
    if (st.type === 'dir') render(t, abs, '', 1);
  });
  if (!p.opts.noreport) {
    io.write('\n' + dirCount + ' directories, ' + fileCount + ' files\n');
  }
  return code;
});
entReg('realpath', function (args, sess, io) {
  var usage = 'Usage: realpath [OPTION]... FILE...\n' +
    'Print the resolved absolute file name.\n' +
    '  -e, --canonicalize-existing  all components must exist\n' +
    '  -m, --canonicalize-missing  no components need exist\n' +
    '  -s, --strip, --no-symlinks  do not expand symlinks\n' +
    '  --relative-to=DIR  print path relative to DIR';
  var p = entArgs('realpath', args, io, usage, {
    bool: 'emsq',
    long: { 'canonicalize-existing': 'e', 'canonicalize-missing': 'm',
            strip: 's', 'no-symlinks': 's', quiet: 'q',
            'relative-to': '=relativeTo' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) { io.writeErr('realpath: missing operand\n'); return 1; }
  var code = 0;
  p.pos.forEach(function (f) {
    var abs = normPath(f, sess.cwd);
    var resolved = p.opts.s ? abs : resolveLink(abs);
    if (!resolved) {
      if (!p.opts.q) io.writeErr('realpath: ' + f + ': Too many levels of symbolic links\n');
      code = 1; return;
    }
    /* resolve symlinked parent components too */
    if (!p.opts.s) {
      var parts = resolved.split('/').filter(Boolean), cur = '';
      parts.forEach(function (seg) {
        cur += '/' + seg;
        var r = resolveLink(cur);
        if (r) cur = r;
      });
      resolved = cur || '/';
    }
    if (p.opts.e && !entLstat(resolved)) {
      if (!p.opts.q) io.writeErr('realpath: ' + f + ': No such file or directory\n');
      code = 1; return;
    }
    if (!p.opts.m && !p.opts.e && !entLstat(resolved)) {
      /* GNU default: all but last component must exist */
      if (!entLstat(parentPath(resolved))) {
        if (!p.opts.q) io.writeErr('realpath: ' + f + ': No such file or directory\n');
        code = 1; return;
      }
    }
    if (p.opts.relativeTo) {
      var base = resolveLink(normPath(p.opts.relativeTo, sess.cwd)) ||
                 normPath(p.opts.relativeTo, sess.cwd);
      var aParts = resolved.split('/').filter(Boolean);
      var bParts = base.split('/').filter(Boolean);
      var common = 0;
      while (common < aParts.length && common < bParts.length &&
             aParts[common] === bParts[common]) common++;
      var rel = [];
      for (var k = common; k < bParts.length; k++) rel.push('..');
      rel.push.apply(rel, aParts.slice(common));
      io.write((rel.join('/') || '.') + '\n');
    } else io.write(resolved + '\n');
  });
  return code;
});
entReg('readlink', function (args, sess, io) {
  var usage = 'Usage: readlink [OPTION]... FILE...\n' +
    'Print value of a symbolic link or canonical file name.\n' +
    '  -f, --canonicalize  -e, --canonicalize-existing\n' +
    '  -m, --canonicalize-missing  -n, --no-newline';
  var p = entArgs('readlink', args, io, usage, {
    bool: 'femn',
    long: { canonicalize: 'f', 'canonicalize-existing': 'e',
            'canonicalize-missing': 'm', 'no-newline': 'n' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) { io.writeErr('readlink: missing operand\n'); return 1; }
  var code = 0;
  p.pos.forEach(function (f) {
    var lst = entLstat(f, sess.cwd);
    if (p.opts.f || p.opts.e || p.opts.m) {
      var flags = p.opts.e ? '-e' : p.opts.m ? '-m' : '';
      var out = '', err = '';
      var rc = PROGRAMS.realpath(flags ? [flags, f] : [f], sess, {
        stdin: '', tty: false,
        write: function (s) { out += s; },
        writeErr: function (s) { err += s; }
      });
      if (rc) { io.writeErr(err); code = 1; return; }
      io.write(p.opts.n ? out.replace(/\n$/, '') : out);
      return;
    }
    if (!lst || lst.type !== 'link') { code = 1; return; }
    io.write(lst.target + (p.opts.n ? '' : '\n'));
  });
  return code;
});
entReg('mktemp', function (args, sess, io) {
  var usage = 'Usage: mktemp [OPTION]... [TEMPLATE]\n' +
    'Create a temporary file or directory and print its name.\n' +
    '  -d, --directory  -p DIR, --tmpdir[=DIR]  -t  template in tmpdir\n' +
    'TEMPLATE must contain at least three X characters in a row.';
  var dir = false, tmpdir = null, template = null, useTmp = false;
  for (var i = 0; i < args.length; i++) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a === '-d' || a === '--directory') dir = true;
    else if (a === '-t') useTmp = true;
    else if (a === '-p') tmpdir = String(args[++i]);
    else if (a.indexOf('--tmpdir=') === 0) tmpdir = a.slice(9);
    else if (a === '--tmpdir') tmpdir = '/tmp';
    else if (a.charAt(0) === '-' && a !== '-') {
      io.writeErr("mktemp: invalid option -- '" + a.charAt(1) + "'\n");
      return 1;
    } else template = a;
  }
  if (!template) template = 'tmp.XXXXXXXXXX';
  if (!/XXX/.test(template)) {
    io.writeErr('mktemp: too few X\'s in template\n');
    return 1;
  }
  var baseDir = tmpdir || (useTmp || template.indexOf('/') < 0
    ? (sess.vars.TMPDIR || '/tmp') : null);
  for (var attempt = 0; attempt < 100; attempt++) {
    var name = template.replace(/X+/g, function (xs) {
      var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      var out = '';
      for (var k = 0; k < xs.length; k++) {
        out += chars.charAt(Math.floor(Math.random() * chars.length));
      }
      return out;
    });
    var path = baseDir && name.charAt(0) !== '/'
      ? normPath(baseDir + '/' + name, sess.cwd)
      : normPath(name, sess.cwd);
    if (entLstat(path)) continue;
    var parent = entStat(parentPath(path));
    if (!parent || parent.type !== 'dir') {
      io.writeErr('mktemp: ' + path + ': No such file or directory\n');
      return 1;
    }
    if (dir) {
      if (!vfsMkdir(path, '/')) continue;
      var dn = entRawNode(path);
      if (dn) { dn.mode = 0o700; dn.uid = entSessUid(sess); }
    } else {
      if (!entWriteFile('mktemp', path, '', sess, io)) return 1;
      var fn = entRawNode(path);
      if (fn) fn.mode = 0o600;
    }
    io.write(path + '\n');
    return 0;
  }
  io.writeErr('mktemp: cannot create temporary file\n');
  return 1;
});
entReg('install', function (args, sess, io) {
  var usage = 'Usage: install [OPTION]... SOURCE... DEST\n' +
    '       install -d DIRECTORY...\n' +
    'Copy files and set attributes.\n' +
    '  -d, --directory  create directories  -m MODE  -o OWNER  -g GROUP\n' +
    '  -p, --preserve-timestamps  -v, --verbose  -t DIR';
  var p = entArgs('install', args, io, usage, {
    bool: 'dpv', val: 'mogt',
    long: { directory: 'd', mode: 'm', owner: 'o', group: 'g',
            'preserve-timestamps': 'p', verbose: 'v',
            'target-directory': 't' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  var mode = p.opts.m ? parseInt(entOptVal(p.opts, 'm'), 8) : null;
  if (p.opts.d) {
    var code = 0;
    p.pos.forEach(function (d) {
      var abs = normPath(d, sess.cwd), cur = '';
      abs.split('/').filter(Boolean).forEach(function (seg) {
        cur += '/' + seg;
        if (!entLstat(cur)) vfsMkdir(cur, '/');
      });
      var n = entRawNode(abs);
      if (n && mode != null) n.mode = mode;
      if (p.opts.v) io.write("install: creating directory '" + d + "'\n");
      if (!entLstat(abs)) code = 1;
    });
    return code;
  }
  var sources = p.pos.slice(), dest = null;
  if (p.opts.t) dest = entOptVal(p.opts, 't');
  else {
    if (sources.length < 2) { io.writeErr('install: missing operand\n'); return 1; }
    dest = sources.pop();
  }
  var destAbs = normPath(dest, sess.cwd);
  var destStat = entStat(destAbs);
  var destIsDir = !!(destStat && destStat.type === 'dir');
  if (sources.length > 1 && !destIsDir) {
    io.writeErr("install: target '" + dest + "' is not a directory\n");
    return 1;
  }
  var rc = 0;
  sources.forEach(function (src) {
    var target = destIsDir
      ? (destAbs === '/' ? '' : destAbs) + '/' + baseName(normPath(src, sess.cwd))
      : destAbs;
    var parent = parentPath(target), cur = '';
    parent.split('/').filter(Boolean).forEach(function (seg) {
      cur += '/' + seg;
      if (!entLstat(cur)) vfsMkdir(cur, '/');
    });
    var result = entCopyOne('install', src, target, sess, io,
                            { preserve: !!p.opts.p, verbose: !!p.opts.v });
    if (result) { rc = result; return; }
    var n = entRawNode(target);
    if (n) {
      n.mode = mode != null ? mode : 0o755;
      if (p.opts.o) {
        var u = entLookupUser(entOptVal(p.opts, 'o'));
        if (u) n.uid = u.uid;
      }
      if (p.opts.g) {
        var g = entLookupGroup(entOptVal(p.opts, 'g'));
        if (g) n.gid = g.gid;
      }
    }
  });
  return rc;
});
entReg('dd', function (args, sess, io) {
  var usage = 'Usage: dd [OPERAND]...\n' +
    'Convert and copy a file.\n' +
    '  if=FILE  of=FILE  bs=BYTES  ibs=BYTES  obs=BYTES  count=N\n' +
    '  skip=N  seek=N  conv=notrunc,ucase,lcase,swab  status=none';
  if (args.indexOf('--help') >= 0) { io.write(usage + '\n'); return 0; }
  var opts = {};
  for (var i = 0; i < args.length; i++) {
    var m = String(args[i]).match(/^([a-z]+)=(.*)$/);
    if (!m) {
      io.writeErr('dd: unrecognized operand: ' + args[i] + '\n');
      return 1;
    }
    opts[m[1]] = m[2];
  }
  var bs = entParseSize(opts.bs) || entParseSize(opts.ibs) || 512;
  var count = opts.count != null ? Number(opts.count) : Infinity;
  var skip = Number(opts.skip || 0) * bs;
  var seek = Number(opts.seek || 0) * bs;
  var conv = (opts.conv || '').split(',');
  var data;
  if (!opts.if || opts.if === '-') data = enc(io.stdin || '');
  else if (opts.if === '/dev/zero') {
    data = new Uint8Array(Math.min(count === Infinity ? bs : count * bs, 67108864));
  } else if (opts.if === '/dev/urandom' || opts.if === '/dev/random') {
    var size = Math.min(count === Infinity ? bs : count * bs, 67108864);
    data = new Uint8Array(size);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      for (var off = 0; off < size; off += 65536) {
        crypto.getRandomValues(data.subarray(off, Math.min(off + 65536, size)));
      }
    } else {
      for (var k = 0; k < size; k++) data[k] = Math.floor(Math.random() * 256);
    }
  } else {
    var st = entStat(opts.if, sess.cwd);
    if (!st) {
      io.writeErr('dd: ' + opts.if + ': No such file or directory\n');
      return 1;
    }
    if (!entCan(sess, st, 4)) return entDeny('dd', opts.if, io);
    data = entRead(opts.if, sess.cwd) || new Uint8Array(0);
  }
  data = data.slice(skip);
  if (count !== Infinity) data = data.slice(0, count * bs);
  var out = new Uint8Array(data);
  if (conv.indexOf('ucase') >= 0 || conv.indexOf('lcase') >= 0) {
    var upper = conv.indexOf('ucase') >= 0;
    for (i = 0; i < out.length; i++) {
      if (upper && out[i] >= 97 && out[i] <= 122) out[i] -= 32;
      if (!upper && out[i] >= 65 && out[i] <= 90) out[i] += 32;
    }
  }
  if (conv.indexOf('swab') >= 0) {
    for (i = 0; i + 1 < out.length; i += 2) {
      var tmp = out[i]; out[i] = out[i + 1]; out[i + 1] = tmp;
    }
  }
  var recordsIn = Math.floor(data.length / bs);
  var partialIn = data.length % bs ? 1 : 0;
  if (!opts.of || opts.of === '-') {
    io.write(entBytesToLatin1(out));
  } else if (opts.of === '/dev/null') {
    /* sink */
  } else {
    var existing = entRead(opts.of, sess.cwd);
    var finalBytes;
    if (conv.indexOf('notrunc') >= 0 && existing) {
      finalBytes = new Uint8Array(Math.max(existing.length, seek + out.length));
      finalBytes.set(existing);
      finalBytes.set(out, seek);
    } else if (seek > 0) {
      finalBytes = new Uint8Array(seek + out.length);
      if (existing) finalBytes.set(existing.slice(0, seek));
      finalBytes.set(out, seek);
    } else finalBytes = out;
    if (!entWriteFile('dd', opts.of, finalBytes, sess, io)) return 1;
  }
  if (opts.status !== 'none') {
    io.writeErr(recordsIn + '+' + partialIn + ' records in\n' +
                recordsIn + '+' + partialIn + ' records out\n' +
                out.length + ' bytes copied\n');
  }
  return 0;
});
entReg('shred', function (args, sess, io) {
  var usage = 'Usage: shred [OPTION]... FILE...\n' +
    'Overwrite files to hide their contents, optionally deleting them.\n' +
    '  -n N, --iterations=N (default 3)  -z, --zero  final zero pass\n' +
    '  -u, --remove  truncate and remove  -v, --verbose\n' +
    'Note: older IndexedDB snapshots may still hold copies; this is\n' +
    'best-effort within the live VFS.';
  var p = entArgs('shred', args, io, usage, {
    bool: 'zuv', val: 'n',
    long: { zero: 'z', remove: 'u', verbose: 'v', iterations: 'n' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) { io.writeErr('shred: missing operand\n'); return 1; }
  var passes = p.opts.n ? Number(entOptVal(p.opts, 'n')) : 3;
  var code = 0;
  p.pos.forEach(function (f) {
    var st = entStat(f, sess.cwd);
    if (!st) {
      io.writeErr('shred: ' + f + ': No such file or directory\n');
      code = 1; return;
    }
    if (st.type === 'dir') {
      io.writeErr('shred: ' + f + ': Is a directory\n');
      code = 1; return;
    }
    if (!entCan(sess, st, 2)) { entDeny('shred', f, io); code = 1; return; }
    var size = Math.max(st.size, 1);
    for (var pass = 0; pass < passes; pass++) {
      var junk = new Uint8Array(size);
      if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        for (var off = 0; off < size; off += 65536) {
          crypto.getRandomValues(junk.subarray(off, Math.min(off + 65536, size)));
        }
      } else {
        for (var k = 0; k < size; k++) junk[k] = Math.floor(Math.random() * 256);
      }
      if (!entWriteFile('shred', f, junk, sess, io)) { code = 1; return; }
      if (p.opts.v) io.writeErr('shred: ' + f + ': pass ' + (pass + 1) + '/' +
                                (passes + (p.opts.z ? 1 : 0)) + ' (random)\n');
    }
    if (p.opts.z) {
      entWriteFile('shred', f, new Uint8Array(size), sess, io);
      if (p.opts.v) io.writeErr('shred: ' + f + ': final pass (zero)\n');
    }
    if (p.opts.u) {
      entWriteFile('shred', f, '', sess, io);
      entRemoveRaw(normPath(f, sess.cwd));
      if (p.opts.v) io.writeErr('shred: ' + f + ': removed\n');
    }
  });
  return code;
});
entReg('basename', function (args, sess, io) {
  var usage = 'Usage: basename NAME [SUFFIX]\n' +
    '       basename -a NAME...  -s SUFFIX  -z, --zero';
  var p = entArgs('basename', args, io, usage, {
    bool: 'az', val: 's', long: { multiple: 'a', suffix: 's', zero: 'z' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) { io.writeErr('basename: missing operand\n'); return 1; }
  var names = p.opts.a || p.opts.s ? p.pos : p.pos.slice(0, 1);
  var suffix = p.opts.s ? entOptVal(p.opts, 's')
    : (!p.opts.a && p.pos[1]) || null;
  names.forEach(function (name) {
    var clean = String(name).replace(/\/+$/, '');
    var base = clean === '' ? '/' : clean.slice(clean.lastIndexOf('/') + 1);
    if (suffix && base.length > suffix.length && base.endsWith(suffix)) {
      base = base.slice(0, -suffix.length);
    }
    io.write(base + (p.opts.z ? '\0' : '\n'));
  });
  return 0;
}, true);
entReg('dirname', function (args, sess, io) {
  var usage = 'Usage: dirname NAME...\n' +
    'Output NAME with its last component removed.  -z, --zero';
  var p = entArgs('dirname', args, io, usage, {
    bool: 'z', long: { zero: 'z' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  if (!p.pos.length) { io.writeErr('dirname: missing operand\n'); return 1; }
  p.pos.forEach(function (name) {
    var clean = String(name).replace(/\/+$/, '');
    var idx = clean.lastIndexOf('/');
    var dir = idx < 0 ? '.' : idx === 0 ? '/' : clean.slice(0, idx);
    io.write(dir + (p.opts.z ? '\0' : '\n'));
  });
  return 0;
}, true);
entReg('pwd', function (args, sess, io) {
  var usage = 'Usage: pwd [OPTION]...\nPrint the current working directory.\n' +
    '  -L, --logical  -P, --physical  resolve symlinks';
  var p = entArgs('pwd', args, io, usage, {
    bool: 'LP', long: { logical: 'L', physical: 'P' }
  });
  if (p.help) return 0;
  if (p.err) return p.err;
  io.write((p.opts.P ? resolveLink(sess.cwd) || sess.cwd : sess.cwd) + '\n');
  return 0;
}, true);
entReg('echo', function (args, sess, io) {
  if (args.length === 1 && args[0] === '--help') {
    io.write('Usage: echo [OPTION]... [STRING]...\n' +
             'Echo STRINGs to standard output.\n' +
             '  -n  no trailing newline  -e  interpret escapes  -E  literal\n');
    return 0;
  }
  var newline = true, escapes = false, i = 0;
  while (i < args.length && /^-[neE]+$/.test(args[i])) {
    if (args[i].indexOf('n') >= 0) newline = false;
    if (args[i].indexOf('e') >= 0) escapes = true;
    if (args[i].indexOf('E') >= 0) escapes = false;
    i++;
  }
  var text = args.slice(i).join(' ');
  if (escapes) {
    var stop = text.indexOf('\\c');
    if (stop >= 0) { text = text.slice(0, stop); newline = false; }
    text = text.replace(/\\(n|t|r|a|b|f|v|e|\\|0[0-7]{0,3}|x[0-9a-fA-F]{1,2})/g,
      function (_m, e) {
        var map = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b',
                    f: '\f', v: '\v', e: '\x1b', '\\': '\\' };
        if (map[e] != null) return map[e];
        if (e.charAt(0) === 'x') return String.fromCharCode(parseInt(e.slice(1), 16));
        return String.fromCharCode(parseInt(e, 8));
      });
  }
  io.write(text + (newline ? '\n' : ''));
  return 0;
}, true);
entReg('printf', function (args, sess, io) {
  if (args.length && args[0] === '--help') {
    io.write('Usage: printf FORMAT [ARGUMENT]...\n' +
             'Format and print ARGUMENTs under control of FORMAT.\n' +
             'Supports %d %i %u %o %x %X %f %e %g %s %c %% and escapes.\n');
    return 0;
  }
  if (!args.length) { io.writeErr('printf: missing operand\n'); return 1; }
  var fmt = String(args[0])
    .replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r')
    .replace(/\\\\/g, '\x01');
  var values = args.slice(1);
  var conversions = (fmt.match(/%[-+ 0#]*\d*(?:\.\d+)?[diouxXeEfFgGcs]/g) || []).length;
  var out = '';
  if (!conversions) out = entSprintf(fmt, []);
  else {
    var idx = 0;
    do {
      out += entSprintf(fmt, values.slice(idx, idx + conversions));
      idx += conversions;
    } while (idx < values.length);
  }
  io.write(out.replace(/\x01/g, '\\'));
  return 0;
}, true);
entReg('arch', function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('Usage: arch\nPrint machine architecture.\n');
    return 0;
  }
  io.write('js\n');
  return 0;
});
entReg('nproc', function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('Usage: nproc\nPrint the number of processing units available.\n');
    return 0;
  }
  io.write('1\n');
  return 0;
});
entReg('who', function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('Usage: who\nShow who is logged on.\n');
    return 0;
  }
  io.write(entPad(entSessUser(sess).name, 8, true) + ' ttyAMA0 ' +
           entStrftime('%F %R', new Date(Date.now() -
             (typeof nowSec === 'function' ? nowSec() * 1000 : 0)), false) + '\n');
  return 0;
});
entReg('users', function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('Usage: users\nPrint the user names of users currently logged in.\n');
    return 0;
  }
  io.write(entSessUser(sess).name + '\n');
  return 0;
});

/* ---- nano / less ---- */
function createNanoEditor(initialText, filename, opts) {
  opts = opts || {};
  var text0 = initialText == null ? '' : String(initialText);
  var lines = text0.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (!lines.length) lines = [''];
  var editor = {
    filename: filename || null,
    row: Math.max(0, Math.min(lines.length - 1, (opts.line || 1) - 1)),
    col: Math.max(0, (opts.col || 1) - 1),
    modified: false,
    mode: 'normal',
    status: '',
    pendingSave: false,
    exitAfterSave: false,
    lineNumbers: !!opts.lineNumbers,
    cutBuffer: null,
    searchTerm: '',
    prompt: '',
    promptLabel: '',
    _lines: lines,
    _undo: [],
    _redo: [],
    _lastCut: false
  };
  editor.col = Math.min(editor.col, lines[editor.row].length);
  function snapshot() {
    editor._undo.push({ lines: editor._lines.slice(), row: editor.row,
                        col: editor.col, modified: editor.modified });
    if (editor._undo.length > 100) editor._undo.shift();
    editor._redo = [];
  }
  function restore(state) {
    editor._lines = state.lines.slice();
    editor.row = state.row;
    editor.col = state.col;
    editor.modified = state.modified;
  }
  editor.text = function () {
    if (editor._lines.length === 1 && editor._lines[0] === '') return '';
    return editor._lines.join('\n') + '\n';
  };
  editor.markSaved = function (name) {
    if (name) editor.filename = name;
    editor.pendingSave = false;
    editor.modified = false;
    editor.status = '[ Wrote ' + enc(editor.text()).length + ' lines ]';
    if (editor.exitAfterSave) return { done: true, code: 0 };
    return { done: false, code: 0 };
  };
  editor.setFilename = function (name) { editor.filename = name; };
  function clampCol() {
    editor.col = Math.max(0, Math.min(editor.col,
                                      editor._lines[editor.row].length));
  }
  function findNext(term, fromRow, fromCol) {
    for (var r = fromRow; r < editor._lines.length; r++) {
      var idx = editor._lines[r].indexOf(term, r === fromRow ? fromCol : 0);
      if (idx >= 0) return { row: r, col: idx };
    }
    for (r = 0; r <= fromRow; r++) {
      idx = editor._lines[r].indexOf(term);
      if (idx >= 0 && (r < fromRow || idx < fromCol)) {
        return { row: r, col: idx };
      }
    }
    return null;
  }
  function startPrompt(mode, label, initial) {
    editor.mode = mode;
    editor.promptLabel = label;
    editor.prompt = initial || '';
  }
  function requestSave(exitAfter) {
    editor.exitAfterSave = !!exitAfter;
    if (!editor.filename) {
      startPrompt('save', 'File Name to Write: ', '');
      return { done: false, code: 0 };
    }
    editor.pendingSave = true;
    return { done: false, code: 0 };
  }
  editor.handleKey = function (key) {
    if (key == null) return { done: false, code: 0 };
    key = String(key);
    var wasCut = editor._lastCut;
    editor._lastCut = false;
    if (editor.mode === 'exit') {
      var answer = key.toLowerCase();
      if (answer === 'y') {
        editor.mode = 'normal';
        return requestSave(true);
      }
      if (answer === 'n') return { done: true, code: 0 };
      editor.mode = 'normal';
      editor.status = 'Cancelled';
      return { done: false, code: 0 };
    }
    if (editor.mode === 'search' || editor.mode === 'save') {
      if (key === 'Escape' || key === '\x1b' || key === '\x03') {
        editor.mode = 'normal';
        editor.status = 'Cancelled';
        editor.exitAfterSave = false;
        return { done: false, code: 0 };
      }
      if (key === 'Enter' || key === '\r' || key === '\n') {
        var value = editor.prompt;
        var mode = editor.mode;
        editor.mode = 'normal';
        if (mode === 'search') {
          var term = value || editor.searchTerm;
          if (!term) return { done: false, code: 0 };
          editor.searchTerm = term;
          var found = findNext(term, editor.row, editor.col + 1);
          if (found) {
            editor.row = found.row;
            editor.col = found.col;
            editor.status = '';
          } else editor.status = '"' + term + '" not found';
          return { done: false, code: 0 };
        }
        if (!value.trim()) {
          editor.status = 'Cancelled';
          editor.exitAfterSave = false;
          return { done: false, code: 0 };
        }
        editor.filename = value.trim();
        editor.pendingSave = true;
        return { done: false, code: 0 };
      }
      if (key === 'Backspace' || key === '\x7f' || key === '\x08') {
        editor.prompt = editor.prompt.slice(0, -1);
        return { done: false, code: 0 };
      }
      if (key === '\x17' && editor.mode === 'search' && !editor.prompt &&
          editor.searchTerm) {
        editor.prompt = editor.searchTerm;
        return { done: false, code: 0 };
      }
      if (key.length === 1 && key >= ' ') editor.prompt += key;
      return { done: false, code: 0 };
    }
    switch (key) {
      case '\x18': case '\x11': /* Ctrl+X / Ctrl+Q */
        if (editor.modified) {
          editor.mode = 'exit';
          return { done: false, code: 0 };
        }
        return { done: true, code: 0 };
      case '\x0f': case '\x13': /* Ctrl+O / Ctrl+S */
        return requestSave(false);
      case '\x17': /* Ctrl+W */
        startPrompt('search', 'Search: ', '');
        return { done: false, code: 0 };
      case '\x0b': { /* Ctrl+K cut line */
        snapshot();
        var cut = editor._lines[editor.row];
        if (wasCut && editor.cutBuffer != null) {
          editor.cutBuffer += '\n' + cut;
        } else editor.cutBuffer = cut;
        editor._lastCut = true;
        editor._lines.splice(editor.row, 1);
        if (!editor._lines.length) editor._lines = [''];
        editor.row = Math.min(editor.row, editor._lines.length - 1);
        editor.col = 0;
        editor.modified = true;
        editor.status = 'Cut text';
        return { done: false, code: 0 };
      }
      case '\x15': { /* Ctrl+U paste */
        if (editor.cutBuffer == null) return { done: false, code: 0 };
        snapshot();
        var pasteLines = editor.cutBuffer.split('\n');
        editor._lines.splice.apply(editor._lines,
          [editor.row, 0].concat(pasteLines));
        editor.row += pasteLines.length;
        editor.row = Math.min(editor.row, editor._lines.length - 1);
        editor.col = 0;
        editor.modified = true;
        editor.status = 'Pasted text';
        return { done: false, code: 0 };
      }
      case '\x01': editor.col = 0; return { done: false, code: 0 };
      case '\x05':
        editor.col = editor._lines[editor.row].length;
        return { done: false, code: 0 };
      case '\x19': /* Ctrl+Y page up */
        editor.row = Math.max(0, editor.row - 20);
        clampCol();
        return { done: false, code: 0 };
      case '\x16': /* Ctrl+V page down */
        editor.row = Math.min(editor._lines.length - 1, editor.row + 20);
        clampCol();
        return { done: false, code: 0 };
      case '\x07': /* Ctrl+G help */
        editor.status = '^O Write Out  ^X Exit  ^W Search  ^K Cut  ' +
                        '^U Paste  ^A/^E Line start/end  Alt+N Numbers';
        return { done: false, code: 0 };
      case '\x0c': /* Ctrl+L refresh / cursor position */
        editor.status = 'line ' + (editor.row + 1) + '/' +
                        editor._lines.length + ', col ' + (editor.col + 1);
        return { done: false, code: 0 };
      case '\x04': key = 'Delete'; break;
      case '\x1f': /* Ctrl+_ undo */
        if (editor._undo.length) {
          editor._redo.push({ lines: editor._lines.slice(), row: editor.row,
                              col: editor.col, modified: editor.modified });
          restore(editor._undo.pop());
        }
        return { done: false, code: 0 };
      default: break;
    }
    if (key === 'Alt+n' || key === 'Alt+N' || key === '\x1bn' || key === '\x1bN') {
      editor.lineNumbers = !editor.lineNumbers;
      return { done: false, code: 0 };
    }
    if (key === 'Alt+u' || key === '\x1bu') {
      if (editor._undo.length) {
        editor._redo.push({ lines: editor._lines.slice(), row: editor.row,
                            col: editor.col, modified: editor.modified });
        restore(editor._undo.pop());
      }
      return { done: false, code: 0 };
    }
    if (key === 'Alt+e' || key === '\x1be') {
      if (editor._redo.length) {
        editor._undo.push({ lines: editor._lines.slice(), row: editor.row,
                            col: editor.col, modified: editor.modified });
        restore(editor._redo.pop());
      }
      return { done: false, code: 0 };
    }
    switch (key) {
      case 'ArrowUp':
        editor.row = Math.max(0, editor.row - 1); clampCol(); break;
      case 'ArrowDown':
        editor.row = Math.min(editor._lines.length - 1, editor.row + 1);
        clampCol(); break;
      case 'ArrowLeft':
        if (editor.col > 0) editor.col--;
        else if (editor.row > 0) {
          editor.row--;
          editor.col = editor._lines[editor.row].length;
        }
        break;
      case 'ArrowRight':
        if (editor.col < editor._lines[editor.row].length) editor.col++;
        else if (editor.row < editor._lines.length - 1) {
          editor.row++; editor.col = 0;
        }
        break;
      case 'Home': editor.col = 0; break;
      case 'End': editor.col = editor._lines[editor.row].length; break;
      case 'PageUp':
        editor.row = Math.max(0, editor.row - 20); clampCol(); break;
      case 'PageDown':
        editor.row = Math.min(editor._lines.length - 1, editor.row + 20);
        clampCol(); break;
      case 'Enter': case '\r': case '\n': {
        snapshot();
        var rest = editor._lines[editor.row].slice(editor.col);
        editor._lines[editor.row] = editor._lines[editor.row].slice(0, editor.col);
        editor._lines.splice(editor.row + 1, 0, rest);
        editor.row++;
        editor.col = 0;
        editor.modified = true;
        break;
      }
      case 'Tab': {
        snapshot();
        var spaces = '    ';
        editor._lines[editor.row] =
          editor._lines[editor.row].slice(0, editor.col) + spaces +
          editor._lines[editor.row].slice(editor.col);
        editor.col += spaces.length;
        editor.modified = true;
        break;
      }
      case 'Backspace': case '\x7f': case '\x08': {
        snapshot();
        if (editor.col > 0) {
          editor._lines[editor.row] =
            editor._lines[editor.row].slice(0, editor.col - 1) +
            editor._lines[editor.row].slice(editor.col);
          editor.col--;
        } else if (editor.row > 0) {
          editor.col = editor._lines[editor.row - 1].length;
          editor._lines[editor.row - 1] += editor._lines[editor.row];
          editor._lines.splice(editor.row, 1);
          editor.row--;
        }
        editor.modified = true;
        break;
      }
      case 'Delete': {
        snapshot();
        if (editor.col < editor._lines[editor.row].length) {
          editor._lines[editor.row] =
            editor._lines[editor.row].slice(0, editor.col) +
            editor._lines[editor.row].slice(editor.col + 1);
        } else if (editor.row < editor._lines.length - 1) {
          editor._lines[editor.row] += editor._lines[editor.row + 1];
          editor._lines.splice(editor.row + 1, 1);
        }
        editor.modified = true;
        break;
      }
      default:
        if (key.length === 1 && key >= ' ') {
          snapshot();
          editor._lines[editor.row] =
            editor._lines[editor.row].slice(0, editor.col) + key +
            editor._lines[editor.row].slice(editor.col);
          editor.col++;
          editor.modified = true;
        }
        break;
    }
    return { done: false, code: 0 };
  };
  editor.render = function (cols, rows) {
    cols = Math.max(20, cols || 80);
    rows = Math.max(5, rows || 24);
    var bodyRows = rows - 3;
    var gutter = editor.lineNumbers
      ? String(editor._lines.length).length + 1 : 0;
    var top = Math.max(0, Math.min(editor.row - Math.floor(bodyRows / 2),
      Math.max(0, editor._lines.length - bodyRows)));
    if (editor.row < top) top = editor.row;
    if (editor.row >= top + bodyRows) top = editor.row - bodyRows + 1;
    function expandTabs(s) {
      var out = '';
      for (var i = 0; i < s.length; i++) {
        if (s.charAt(i) === '\t') out += ' '.repeat(4 - out.length % 4);
        else out += s.charAt(i);
      }
      return out;
    }
    var displayCol = expandTabs(
      editor._lines[editor.row].slice(0, editor.col)).length;
    var hScroll = Math.max(0, displayCol - (cols - gutter - 2));
    var title = '  MouseKernel nano  File: ' +
      (editor.filename || 'New Buffer') +
      (editor.modified ? '  [Modified]' : '');
    var out = '\x1b[H\x1b[2J' + '\x1b[7m' +
      entPad(title.slice(0, cols), cols, true) + '\x1b[0m\r\n';
    for (var r = 0; r < bodyRows; r++) {
      var idx = top + r;
      var lineText = '';
      if (idx < editor._lines.length) {
        if (gutter) {
          lineText += entPad(idx + 1, gutter - 1) + ' ';
        }
        lineText += expandTabs(editor._lines[idx]).slice(hScroll,
                                                          hScroll + cols - gutter);
      }
      out += entPad(lineText.slice(0, cols), cols, true) + '\r\n';
    }
    var statusLine;
    if (editor.mode === 'exit') {
      statusLine = 'Save modified buffer?  Y Yes  N No  C Cancel';
    } else if (editor.mode === 'search' || editor.mode === 'save') {
      statusLine = editor.promptLabel + editor.prompt;
    } else statusLine = editor.status;
    out += '\x1b[7m' + entPad(statusLine.slice(0, cols), cols, true) +
           '\x1b[0m\r\n';
    out += entPad('^O Write Out  ^X Exit  ^W Where Is  ^K Cut  ^U Paste  ' +
                  '^G Help', cols, true).slice(0, cols);
    var cursorRow = editor.row - top + 2;
    var cursorCol = gutter + displayCol - hScroll + 1;
    if (editor.mode === 'search' || editor.mode === 'save') {
      cursorRow = rows - 1;
      cursorCol = editor.promptLabel.length + editor.prompt.length + 1;
    }
    out += '\x1b[' + cursorRow + ';' + Math.min(cols, cursorCol) + 'H';
    return out;
  };
  return editor;
}
entReg('nano', async function (args, sess, io) {
  var usage = 'Usage: nano [OPTION]... [[+LINE[,COLUMN]] FILE]...\n' +
    'Full-screen text editor.\n' +
    '  -l, --linenumbers  show line numbers  -w  do not hard-wrap (accepted)\n' +
    'Keys: ^O write out, ^X exit, ^W search, ^K cut line, ^U paste,\n' +
    '^A/^E line start/end, ^Y/^V page up/down, Alt+N line numbers.';
  var lineNumbers = false, startLine = 1, startCol = 1, files = [];
  for (var i = 0; i < args.length; i++) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a === '-l' || a === '--linenumbers') lineNumbers = true;
    else if (a === '-w' || a === '--nowrap') { /* accepted */ }
    else if (/^\+\d+(,\d+)?$/.test(a)) {
      var parts = a.slice(1).split(',');
      startLine = Number(parts[0]);
      startCol = Number(parts[1] || 1);
    } else if (a.charAt(0) === '-' && a !== '-') {
      io.writeErr("nano: invalid option -- '" + a.charAt(1) + "'\n");
      return 1;
    } else files.push(a);
  }
  if (!io.tty) {
    io.writeErr('nano: requires a tty\n');
    return 1;
  }
  if (!files.length) files = [null];
  var code = 0;
  for (var fi = 0; fi < files.length; fi++) {
    var file = files[fi], initial = '';
    if (file) {
      var st = entStat(file, sess.cwd);
      if (st && st.type === 'dir') {
        io.writeErr('nano: ' + file + ': Is a directory\n');
        code = 1; continue;
      }
      if (st && !entCan(sess, st, 4)) {
        entDeny('nano', file, io);
        code = 1; continue;
      }
      var data = st ? entRead(file, sess.cwd) : null;
      initial = data ? dec(data) : '';
    }
    var editor = createNanoEditor(initial, file,
      { line: startLine, col: startCol, lineNumbers: lineNumbers });
    var size = entTermSize(io, sess);
    var done = false;
    while (!done) {
      io.write(editor.render(size.cols, size.rows));
      var key = await entReadKey(io, 0);
      if (key == null) break;
      var result = editor.handleKey(key);
      if (editor.pendingSave) {
        var target = editor.filename;
        if (entWriteFile('nano', target, editor.text(), sess, io)) {
          result = editor.markSaved(target);
        } else {
          editor.pendingSave = false;
          editor.exitAfterSave = false;
          editor.status = '[ Error writing ' + target + ' ]';
          result = { done: false, code: 1 };
          code = 1;
        }
      }
      if (result.done) {
        code = result.code || code;
        done = true;
      }
    }
  }
  io.write('\x1b[H\x1b[2J');
  return code;
});
entReg('edit', PROGRAMS.nano);
function createLessPager(text, opts) {
  opts = opts || {};
  var lines = linesOf(text == null ? '' : String(text));
  var pager = {
    lines: lines,
    top: Math.max(0, Math.min(lines.length - 1, (opts.line || 1) - 1)),
    mode: 'normal',
    prompt: '',
    searchTerm: opts.pattern || '',
    lineNumbers: !!opts.lineNumbers,
    filename: opts.filename || null,
    status: ''
  };
  if (pager.searchTerm) {
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf(pager.searchTerm) >= 0) { pager.top = i; break; }
    }
  }
  function pageSize(rows) { return Math.max(1, (rows || 24) - 1); }
  pager.handleKey = function (key, rows) {
    if (key == null) return { done: false, code: 0 };
    key = String(key);
    var page = pageSize(rows);
    var maxTop = Math.max(0, pager.lines.length - 1);
    if (pager.mode === 'search') {
      if (key === 'Escape' || key === '\x1b' || key === '\x03') {
        pager.mode = 'normal';
        return { done: false, code: 0 };
      }
      if (key === 'Enter' || key === '\r' || key === '\n') {
        pager.mode = 'normal';
        if (pager.prompt) pager.searchTerm = pager.prompt;
        return pager.search(1);
      }
      if (key === 'Backspace' || key === '\x7f') {
        pager.prompt = pager.prompt.slice(0, -1);
        return { done: false, code: 0 };
      }
      if (key.length === 1 && key >= ' ') pager.prompt += key;
      return { done: false, code: 0 };
    }
    switch (key) {
      case 'q': case 'Q': case '\x03':
        return { done: true, code: 0 };
      case ' ': case 'f': case 'PageDown': case '\x16':
        pager.top = Math.min(maxTop, pager.top + page); break;
      case 'b': case 'PageUp': case '\x19':
        pager.top = Math.max(0, pager.top - page); break;
      case 'd': pager.top = Math.min(maxTop, pager.top + Math.floor(page / 2)); break;
      case 'u': pager.top = Math.max(0, pager.top - Math.floor(page / 2)); break;
      case 'Enter': case '\r': case '\n': case 'j': case 'ArrowDown':
        pager.top = Math.min(maxTop, pager.top + 1); break;
      case 'k': case 'ArrowUp':
        pager.top = Math.max(0, pager.top - 1); break;
      case 'g': case 'Home': pager.top = 0; break;
      case 'G': case 'End':
        pager.top = Math.max(0, pager.lines.length - page); break;
      case '/':
        pager.mode = 'search';
        pager.prompt = '';
        break;
      case 'n': return pager.search(1);
      case 'N': return pager.search(-1);
      case '=':
        pager.status = (pager.filename || '(stdin)') + ' lines ' +
          (pager.top + 1) + '-' +
          Math.min(pager.lines.length, pager.top + page) + '/' +
          pager.lines.length;
        break;
      default: break;
    }
    return { done: false, code: 0 };
  };
  pager.search = function (direction) {
    if (!pager.searchTerm) {
      pager.status = 'No previous search';
      return { done: false, code: 0 };
    }
    var start = pager.top + (direction > 0 ? 1 : -1);
    var i;
    if (direction > 0) {
      for (i = start; i < pager.lines.length; i++) {
        if (pager.lines[i].indexOf(pager.searchTerm) >= 0) {
          pager.top = i;
          pager.status = '';
          return { done: false, code: 0 };
        }
      }
      for (i = 0; i <= pager.top; i++) {
        if (pager.lines[i].indexOf(pager.searchTerm) >= 0) {
          pager.top = i;
          pager.status = 'Search hit BOTTOM, continuing at TOP';
          return { done: false, code: 0 };
        }
      }
    } else {
      for (i = start; i >= 0; i--) {
        if (pager.lines[i].indexOf(pager.searchTerm) >= 0) {
          pager.top = i;
          pager.status = '';
          return { done: false, code: 0 };
        }
      }
      for (i = pager.lines.length - 1; i >= pager.top; i--) {
        if (pager.lines[i].indexOf(pager.searchTerm) >= 0) {
          pager.top = i;
          pager.status = 'Search hit TOP, continuing at BOTTOM';
          return { done: false, code: 0 };
        }
      }
    }
    pager.status = 'Pattern not found: ' + pager.searchTerm;
    return { done: false, code: 0 };
  };
  pager.visibleLines = function (rows) {
    return pager.lines.slice(pager.top, pager.top + pageSize(rows));
  };
  pager.render = function (cols, rows) {
    cols = Math.max(20, cols || 80);
    rows = Math.max(3, rows || 24);
    var page = pageSize(rows);
    var gutter = pager.lineNumbers ? String(pager.lines.length).length + 1 : 0;
    var out = '\x1b[H\x1b[2J';
    for (var r = 0; r < page; r++) {
      var idx = pager.top + r;
      var lineText = '';
      if (idx < pager.lines.length) {
        if (gutter) lineText += entPad(idx + 1, gutter - 1) + ' ';
        lineText += pager.lines[idx].slice(0, cols - gutter);
      } else if (pager.lines.length) lineText = '~';
      out += entPad(lineText.slice(0, cols), cols, true) + '\r\n';
    }
    var status;
    if (pager.mode === 'search') status = '/' + pager.prompt;
    else if (pager.status) status = pager.status;
    else if (pager.top + page >= pager.lines.length) status = '(END)';
    else status = ':';
    out += '\x1b[7m' + entPad(status.slice(0, cols), cols, true) + '\x1b[0m';
    return out;
  };
  return pager;
}
entReg('less', async function (args, sess, io) {
  var usage = 'Usage: less [OPTION]... [FILE]...\n' +
    'View file contents one screen at a time.\n' +
    '  -N, --LINE-NUMBERS  -S, --chop-long-lines (accepted)\n' +
    '  +LINE  start at LINE  -p PATTERN  start at first match\n' +
    'Keys: space/f page down, b page up, j/k line, g/G start/end,\n' +
    '/ search, n/N next/previous match, q quit.\n' +
    'Non-tty output behaves like cat.';
  var lineNumbers = false, startLine = 1, pattern = null, files = [];
  for (var i = 0; i < args.length; i++) {
    var a = String(args[i]);
    if (a === '--help') { io.write(usage + '\n'); return 0; }
    else if (a === '-N' || a === '--LINE-NUMBERS') lineNumbers = true;
    else if (a === '-S' || a === '--chop-long-lines') { /* accepted */ }
    else if (/^\+\d+$/.test(a)) startLine = Number(a.slice(1));
    else if (a === '-p') pattern = String(args[++i] || '');
    else if (a.indexOf('-p') === 0) pattern = a.slice(2);
    else if (a.charAt(0) === '-' && a !== '-') {
      io.writeErr("less: invalid option -- '" + a.charAt(1) + "'\n");
      return 1;
    } else files.push(a);
  }
  var input = entReadInputs('less', files, sess, io);
  if (!io.tty) {
    input.items.forEach(function (f) { io.write(f.text); });
    return input.code;
  }
  var size = entTermSize(io, sess);
  for (var fi = 0; fi < input.items.length; fi++) {
    var item = input.items[fi];
    var pager = createLessPager(item.text,
      { line: startLine, pattern: pattern, lineNumbers: lineNumbers,
        filename: item.name });
    while (true) {
      io.write(pager.render(size.cols, size.rows));
      var key = await entReadKey(io, 0);
      if (key == null) break;
      if (pager.handleKey(key, size.rows).done) break;
    }
  }
  io.write('\x1b[H\x1b[2J');
  return input.code;
});
entReg('more', PROGRAMS.less);
ENTERPRISE_COMMANDS.sort();

/* ===== enterprise shell fragment ===== */
/* ================================================================== */
/* MouseKernel 7.4 enterprise: Bash/sh-compatible shell engine.       */
/* Plain fragment: inserted inside the mousekernel IIFE before the    */
/* boot section. Later declarations override the base runShell and    */
/* isComplete. Uses only the documented base globals. Enterprise CSP  */
/* rules are honoured: no dynamic code generation of any kind;        */
/* scripts are interpreted by the parser below, and #!/bin/js files   */
/* are refused with exit code 126. Internal helpers use an x prefix.  */
/*                                                                    */
/* KNOWN GAPS (deliberate, documented):                               */
/* - Pipelines run sequentially with captured stdout, not truly       */
/*   concurrently; infinite producers piped to head will not stop.    */
/* - Process substitution is materialised as temp files in /tmp,      */
/*   not anonymous fds; >(cmd) runs after the main command finishes.  */
/* - Alias expansion happens at execution time and is always on       */
/*   (bash enables it only interactively / via shopt, at parse time), */
/*   so an alias defined and used on one line expands here but not    */
/*   in bash. extglob patterns are always recognised.                 */
/* - No coproc; compgen/complete/bind/fc/enable/ulimit/caller/times   */
/*   are absent. Signals are bookkeeping only: kill marks a job, it   */
/*   cannot interrupt a running JavaScript program. INT/DEBUG/RETURN  */
/*   traps are basic; job control has no terminal process groups.     */
/* - Arithmetic uses JS numbers (no 64-bit wraparound); string        */
/*   length/indexing counts UTF-16 code units; collation is by code   */
/*   point, not locale. LINENO is approximate.                        */
/* - Heredocs inside command substitution are handled approximately. */
/*   Namerefs are basic. Symlink tests depend on vfsStat rawType.     */
/* - read against a real tty needs io.readLine/readKey from the       */
/*   integrator; stdin is otherwise a consumable string queue.        */
/* ================================================================== */
function xSyntax(msg,incomplete,token){ this.message=msg;this.incomplete=!!incomplete;this.token=token||null;
 this.isShxSyntax=true; } function xError(msg,code,fatal){ this.message=msg;this.code=code==null?1:code;
 this.fatal=!!fatal;this.isShxError=true;this.printed=false; } function xExitSignal(code){
 var e=new FlowSignal('exit',code==null?0:code); return e; }
function xIsName(s){return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s||'');} function xQuote(s){ s=String(s);
 if(s==='')return "''"; if(/^[A-Za-z0-9_@%+=:,.\/-]+$/.test(s))return s; return "'"+s.replace(/'/g,"'\\''")+"'";
} function xShellName(sess){ return sess&&sess.bashMode?'bash':'sh'; }
function xErrPrefix(sess){return xShellName(sess)+': ';}
/* ---------------- session initialisation ---------------- */
function xInitSess(sess){ if(!sess)sess={}; if(!sess.vars)sess.vars={}; var v=sess.vars;
 if(sess.cwd==null)sess.cwd=v.PWD||'/'; if(sess.lastCode==null)sess.lastCode=0;
 if(!sess.functions)sess.functions={}; if(!sess.positional)sess.positional=[]; if(!sess.aliases)sess.aliases={};
 if(sess.umask==null)sess.umask=0o022; if(sess.exited==null)sess.exited=false; if(!sess.arrays)sess.arrays={};
 if(!sess.setOpts)sess.setOpts={}; var so=sess.setOpts; if(so.braceexpand==null)so.braceexpand=true;
 if(so.hashall==null)so.hashall=true; if(so.expandAliases==null)so.expandAliases=true;
 if(!sess.shopt)sess.shopt={}; var sh=sess.shopt;
 ['nullglob','dotglob','globstar','failglob','nocaseglob','nocasematch',
 'lastpipe','expand_aliases','histappend','checkwinsize','cmdhist',
 'sourcepath','promptvars','extquote','inherit_errexit'].forEach(function(k){ if(sh[k]==null)sh[k]=false; });
 if(sh.extglob==null)sh.extglob=true; if(sh.expand_aliases==null)sh.expand_aliases=true;
 sh.expand_aliases=so.expandAliases!==false; if(!sess.traps)sess.traps={}; if(!sess.history)sess.history=[];
 if(!sess.jobs)sess.jobs=[]; if(!sess.localScopes)sess.localScopes=[];
 if(!sess.dirStack)sess.dirStack=[sess.cwd]; if(!sess.exported)sess.exported={};
 if(!sess.readonlyVars)sess.readonlyVars={}; if(!sess.intVars)sess.intVars={};
 if(!sess.caseVars)sess.caseVars={}; if(!sess.namerefs)sess.namerefs={};
 if(!sess.exportedFuncs)sess.exportedFuncs={}; if(!sess.disabledBuiltins)sess.disabledBuiltins={};
 if(!sess.hash)sess.hash={}; if(!sess.fds)sess.fds={}; if(!sess.funcStack)sess.funcStack=[];
 if(sess.funcDepth==null)sess.funcDepth=0; if(sess.sourceDepth==null)sess.sourceDepth=0;
 if(sess.loopDepth==null)sess.loopDepth=0; if(sess._runDepth==null)sess._runDepth=0;
 if(sess.pid==null)sess.pid=2; if(sess.lastBgPid==null)sess.lastBgPid=0;
 if(sess.zero==null)sess.zero=sess.bashMode?'bash':'sh'; if(sess.bashMode==null)sess.bashMode=false;
 if(sess._startTime==null)sess._startTime=Date.now();
 if(sess._secondsBase==null)sess._secondsBase=sess._startTime;
 if(sess._randState==null)sess._randState=(Date.now()%2147483647)||12345; if(sess.lineno==null)sess.lineno=1;
 var defaults={PATH:'/bin:/sbin',HOME:'/',USER:'root', LOGNAME:'root',SHELL:sess.bashMode?'/bin/bash':'/bin/sh',
  TERM:'linux',HOSTNAME:'mousekernel',PWD:sess.cwd,OLDPWD:'',
  IFS:' \t\n',OPTIND:'1',OPTERR:'1',PS1:'\\s-\\v\\$ ', PS2:'> ',PS4:'+ ',PS3:'#? ',OSTYPE:'mousekernel',
  MACHTYPE:'js-mousekernel',HOSTTYPE:'js',HISTSIZE:'500', HISTFILESIZE:'500',MAILCHECK:'60'};
 Object.keys(defaults).forEach(function(k){ if(v[k]==null)v[k]=defaults[k]; });
 ['PATH','HOME','USER','LOGNAME','SHELL','TERM','HOSTNAME','PWD'].forEach(
  function(k){if(sess.exported[k]==null)sess.exported[k]=true;}); if(sess.bashMode){
  if(v.BASH_VERSION==null)v.BASH_VERSION='5.2.0(1)-mouse'; if(v.BASH==null)v.BASH='/bin/bash';
  if(!sess.arrays.BASH_VERSINFO){ sess.arrays.BASH_VERSINFO=xMakeArray(['5','2','0','1','release','js']); } }
 if(!sess.arrays.GROUPS)sess.arrays.GROUPS=xMakeArray(['0']);
 if(!sess.arrays.PIPESTATUS)sess.arrays.PIPESTATUS=xMakeArray(['0']); return sess; } function xMakeArray(list){
 var a={assoc:false,map:{}}; (list||[]).forEach(function(val,i){a.map[String(i)]=String(val);}); return a; }
function xGetArray(sess,name,create){ var a=sess.arrays[name]; if(a&&Array.isArray(a)){
  var conv={assoc:false,map:{}}; a.forEach(function(val,i){if(val!=null)conv.map[String(i)]=String(val);});
  a=sess.arrays[name]=conv; } if(!a&&create)a=sess.arrays[name]={assoc:false,map:{}}; return a||null; }
function xArrayKeys(a){ if(!a)return[]; var keys=Object.keys(a.map);
 if(!a.assoc)keys.sort(function(x,y){return(+x)-(+y);}); return keys; } function xArrayValues(a){
 return xArrayKeys(a).map(function(k){return a.map[k];}); } function xCloneSess(sess){ xInitSess(sess);
 var c={}; Object.keys(sess).forEach(function(k){c[k]=sess[k];}); c.vars=Object.assign({},sess.vars);
 c.arrays={}; Object.keys(sess.arrays).forEach(function(k){ var a=xGetArray(sess,k,false);
  if(a)c.arrays[k]={assoc:a.assoc,map:Object.assign({},a.map)}; });
 c.functions=Object.assign({},sess.functions); c.aliases=Object.assign({},sess.aliases);
 c.positional=sess.positional.slice(); c.setOpts=Object.assign({},sess.setOpts);
 c.shopt=Object.assign({},sess.shopt); c.traps=Object.assign({},sess.traps); c.history=sess.history.slice();
 c.jobs=[]; c.localScopes=sess.localScopes.map(function(f){ var o={};
  Object.keys(f).forEach(function(k){o[k]=f[k];}); return o; }); c.dirStack=sess.dirStack.slice();
 c.exported=Object.assign({},sess.exported); c.readonlyVars=Object.assign({},sess.readonlyVars);
 c.intVars=Object.assign({},sess.intVars); c.caseVars=Object.assign({},sess.caseVars);
 c.namerefs=Object.assign({},sess.namerefs); c.exportedFuncs=Object.assign({},sess.exportedFuncs);
 c.disabledBuiltins=Object.assign({},sess.disabledBuiltins); c.hash=Object.assign({},sess.hash);
 c.fds=Object.assign({},sess.fds); c.funcStack=sess.funcStack.slice(); c._runDepth=0;
 c._procOut=null;c._procTemps=null; return c; } function xChildSess(sess,bashMode){ xInitSess(sess);
 var c=xCloneSess(sess); var vars={}; Object.keys(sess.vars).forEach(function(k){
  if(sess.exported[k])vars[k]=sess.vars[k]; }); c.vars=vars; c.arrays={}; c.functions={};
 Object.keys(sess.functions).forEach(function(k){ if(sess.exportedFuncs[k])c.functions[k]=sess.functions[k]; });
 c.aliases={}; c.traps={}; c.jobs=[]; c.localScopes=[]; c.funcStack=[];
 c.funcDepth=0;c.sourceDepth=0;c.loopDepth=0; c.setOpts={braceexpand:true,hashall:true,expandAliases:true};
 c.shopt={}; c.readonlyVars={};c.intVars={};c.caseVars={};c.namerefs={};
 c.exportedFuncs={};c.disabledBuiltins={};c.hash={}; c.history=sess.history?sess.history.slice():[];
 c.bashMode=!!bashMode; c.zero=bashMode?'bash':'sh'; c.exited=false; c.lastCode=0; c._expansionFatal=false;
 c._startTime=Date.now();c._secondsBase=c._startTime; c.vars.SHELL=bashMode?'/bin/bash':'/bin/sh';
 if(bashMode)c.vars.BASH_VERSION='5.2.0(1)-mouse';
 else delete c.vars.BASH_VERSION; xInitSess(c); Object.keys(vars).forEach(function(k){c.exported[k]=true;});
 return c; }
/* ---------------- variable access ---------------- */
function xResolveName(sess,name){ var seen={},cur=name; while(sess.namerefs&&sess.namerefs[cur]&&!seen[cur]){
  seen[cur]=true; cur=sess.namerefs[cur]; } return cur; } function xFlagsString(sess,io){
 var so=sess.setOpts,f=''; if(so.allexport)f+='a'; if(so.braceexpand!==false)f+='B'; if(so.noclobber)f+='C';
 if(so.e)f+='e'; if(so.noglob)f+='f'; if(so.hashall!==false)f+='h'; if(sess.histExpand||(io&&io.tty))f+='H';
 if(io&&io.tty)f+='i'; if(so.monitor)f+='m'; if(so.u)f+='u'; if(so.verbose)f+='v'; if(so.x)f+='x';
 if(!sess.bashMode)f+='s'; return f||'h'; } function xGetVar(sess,name,io){ xInitSess(sess);
 name=xResolveName(sess,name); switch(name){ case 'RANDOM':{
   sess._randState=(sess._randState*1103515245+12345)%2147483648;
   return String(Math.floor(sess._randState/65536)%32768); } case 'SECONDS':
   return String(Math.max(0,Math.floor((Date.now()-sess._secondsBase)/1000)));
  case 'LINENO':return String(sess.lineno||1); case 'PPID':return String(sess.ppid==null?1:sess.ppid);
  case 'UID':return String(sess.uid==null?0:sess.uid); case 'EUID':return String(sess.uid==null?0:sess.uid);
  case 'BASHPID':return String(sess.pid||2); case 'EPOCHSECONDS':return String(Math.floor(Date.now()/1000));
  case 'EPOCHREALTIME':return(Date.now()/1000).toFixed(6); case 'SHELLOPTS':{ var names=[];
   var map={e:'errexit',u:'nounset',x:'xtrace', pipefail:'pipefail',noclobber:'noclobber',noglob:'noglob',
    allexport:'allexport',verbose:'verbose',monitor:'monitor', hashall:'hashall',braceexpand:'braceexpand'};
   Object.keys(map).forEach(function(k){ if(sess.setOpts[k])names.push(map[k]); });
   return names.sort().join(':'); } case 'BASHOPTS':{ return Object.keys(sess.shopt).filter(function(k){
    return sess.shopt[k]; }).sort().join(':'); } case 'FUNCNAME':return sess.funcStack[0]||'';
  case 'PWD':return sess.cwd; case 'OLDPWD':return sess.vars.OLDPWD||''; } var a=xGetArray(sess,name,false);
 if(a&&sess.vars[name]==null){ var keys=xArrayKeys(a); return keys.length?String(a.map[keys[0]]):''; }
 var v=sess.vars[name]; return v==null?undefined:String(v); } function xVarIsSet(sess,name){
 name=xResolveName(sess,name); if(['RANDOM','SECONDS','LINENO','PPID','UID','EUID','BASHPID',
   'EPOCHSECONDS','EPOCHREALTIME','SHELLOPTS','BASHOPTS','PWD']
   .indexOf(name)>=0)return true; if(sess.vars[name]!=null)return true; var a=xGetArray(sess,name,false);
 return!!a&&xArrayKeys(a).length>0; } function xSetVar(sess,name,value,io){ xInitSess(sess); var orig=name;
 name=xResolveName(sess,name); if(sess.readonlyVars[name]||sess.readonlyVars[orig]){
  throw new xError(xErrPrefix(sess)+name+': readonly variable',1,false); } value=value==null?'':String(value);
 if(name==='RANDOM'){ var seed=parseInt(value,10);
  sess._randState=isNaN(seed)?12345:(Math.abs(seed)%2147483647)||12345; return value; } if(name==='SECONDS'){
  var s=parseInt(value,10)||0; sess._secondsBase=Date.now()-s*1000; return value; }
 if(sess.caseVars[name]==='l')value=value.toLowerCase(); if(sess.caseVars[name]==='u')value=value.toUpperCase();
 if(sess.intVars[name]){ if(!/^[+-]?[0-9]+$/.test(value.trim())){ value=String(xArithSync(value,sess,io)); } }
 var a=xGetArray(sess,name,false); if(a&&sess.vars[name]==null&&xArrayKeys(a).length){ var keys=xArrayKeys(a);
  a.map[a.assoc?keys[0]:'0']=value; return value; } sess.vars[name]=value;
 if(name==='PWD')sess.cwd=normPath(value,'/'); if(sess.setOpts.allexport)sess.exported[name]=true; return value;
} function xUnsetVar(sess,name){ name=xResolveName(sess,name); if(sess.readonlyVars[name]){
  throw new xError(xErrPrefix(sess)+name+': readonly variable',1,false); } delete sess.vars[name];
 delete sess.arrays[name]; delete sess.exported[name]; delete sess.intVars[name]; delete sess.caseVars[name]; }
/* ---------------- glob patterns ---------------- */
var X_LIT='\uE000'; function xLitEncode(s){
 return String(s).replace(/[*?[\]()|!@+\\]/g,function(c){return X_LIT+c;}); } function xPosixClass(name){
 switch(name){ case 'alpha':return 'A-Za-z'; case 'digit':return '0-9'; case 'alnum':return 'A-Za-z0-9';
  case 'space':return '\\s'; case 'upper':return 'A-Z'; case 'lower':return 'a-z';
  case 'xdigit':return 'A-Fa-f0-9'; case 'punct':return '!-/:-@\\[-`{-~';
  case 'cntrl':return '\\x00-\\x1f\\x7f'; case 'print':return '\\x20-\\x7e'; case 'graph':return '\\x21-\\x7e';
  case 'blank':return ' \\t'; case 'word':return 'A-Za-z0-9_'; default:return ''; } } function xGlobToRe(pat){
 var i=0,n=pat.length,out=''; function parseAlt(stopAtParen){ var parts=[''],depth=0; while(i<n){ var c=pat[i];
   if(c===X_LIT&&i+1<n){parts[parts.length-1]+=escRe(pat[i+1]);i+=2;continue;}
   if(c==='\\'&&i+1<n){parts[parts.length-1]+=escRe(pat[i+1]);i+=2;continue;}
   if(stopAtParen&&c==='|'&&depth===0){parts.push('');i++;continue;}
   if(stopAtParen&&c===')'&&depth===0){i++;break;} if((c==='@'||c==='*'||c==='+'||c==='?'||c==='!')&&
     pat[i+1]==='('){ var op=c;i+=2; var inner=parseAlt(true); var grp='(?:'+inner.join('|')+')';
    if(op==='@')parts[parts.length-1]+=grp;
    else if(op==='*')parts[parts.length-1]+=grp+'*';
    else if(op==='+')parts[parts.length-1]+=grp+'+';
    else if(op==='?')parts[parts.length-1]+=grp+'?';
    else parts[parts.length-1]+='(?!(?:'+inner.join('|')+')$)[\\s\\S]*'; continue; }
   if(c==='*'){parts[parts.length-1]+='[\\s\\S]*';i++;continue;}
   if(c==='?'){parts[parts.length-1]+='[\\s\\S]';i++;continue;} if(c==='['){ var j=i+1,neg=false,cls='';
    if(pat[j]==='!'||pat[j]==='^'){neg=true;j++;} if(pat[j]===']'){cls+='\\]';j++;} var closed=false;
    while(j<n){ if(pat[j]===']'&&cls){closed=true;break;} if(pat[j]==='['&&pat[j+1]===':'){
      var end=pat.indexOf(':]',j+2); if(end>0){ cls+=xPosixClass(pat.slice(j+2,end)); j=end+2;continue; } }
     if(pat[j]===X_LIT&&j+1<n){cls+=escRe(pat[j+1]);j+=2;continue;}
     if(pat[j]==='\\'&&j+1<n){cls+=escRe(pat[j+1]);j+=2;continue;} cls+=pat[j]==='^'?'\\^':pat[j]; j++; }
    if(closed&&cls){ parts[parts.length-1]+='['+(neg?'^':'')+cls+']'; i=j+1;continue; }
    parts[parts.length-1]+='\\[';i++;continue; } parts[parts.length-1]+=escRe(c); i++; } return parts; }
 out=parseAlt(false).join('|'); return out; } function xPatternRe(pat,sess){
 var flags=sess&&sess.shopt&&sess.shopt.nocasematch?'i':''; return new RegExp('^(?:'+xGlobToRe(pat)+')$',flags);
} function xPatternMatch(pat,str,sess){ try {return xPatternRe(pat,sess).test(String(str));}
 catch(e){return pat===str;} } function xPatternHasMeta(pat){ for(var i=0;i<pat.length;i++){ var c=pat[i];
  if(c===X_LIT){i++;continue;} if(c==='*'||c==='?'||c==='[')return true;
  if((c==='@'||c==='+'||c==='!')&&pat[i+1]==='(')return true; } return false; }
/* ---------------- arithmetic ---------------- */
function xArithNumber(tok,sess){ var s=tok; var m=s.match(/^([0-9]+)#([0-9A-Za-z@_]+)$/); if(m){
  var base=parseInt(m[1],10); if(base<2||base>64){
   throw new xError(xErrPrefix(sess)+s+': invalid number base',1,false); }
  var digits='0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ@_'; var val=0;
  for(var i=0;i<m[2].length;i++){ var d=digits.indexOf(m[2][i]); if(base<=36&&d>=36)d-=26; if(d<0||d>=base){
    throw new xError(xErrPrefix(sess)+s+': value too great for base',1,false); } val=val*base+d; } return val; }
 if(/^0[xX][0-9A-Fa-f]+$/.test(s))return parseInt(s,16); if(/^0[0-9]+$/.test(s)){ if(/[89]/.test(s)){
   throw new xError(xErrPrefix(sess)+s+': value too great for base (error token is "'+s+'")',1,false); }
  return parseInt(s,8); } if(/^[0-9]+$/.test(s))return parseInt(s,10);
 throw new xError(xErrPrefix(sess)+s+': syntax error in expression',1,false); }
function xArithTokens(expr,sess){ var toks=[],i=0,n=expr.length;
 var multi=['<<=','>>=','**','<<','>>','<=','>=','==','!=',
  '&&','||','++','--','+=','-=','*=','/=','%=','&=','^=','|=']; while(i<n){ var c=expr[i];
  if(c===' '||c==='\t'||c==='\n'||c==='\r'){i++;continue;} if(/[0-9]/.test(c)){ var j=i;
   while(j<n&&/[0-9A-Za-z#@_]/.test(expr[j]))j++; toks.push({t:'num',v:expr.slice(i,j)});i=j;continue; }
  if(/[A-Za-z_]/.test(c)){ var k=i; while(k<n&&/[A-Za-z0-9_]/.test(expr[k]))k++;
   toks.push({t:'name',v:expr.slice(i,k)});i=k;continue; } if(c==='"'||c==="'"){ var q=c,buf=''; i++;
   while(i<n&&expr[i]!==q)buf+=expr[i++]; i++; toks.push({t:'str',v:buf});continue; } var matched=null;
  for(var mi=0;mi<multi.length;mi++){ if(expr.substr(i,multi[mi].length)===multi[mi]){matched=multi[mi];break;}
  } if(matched){toks.push({t:'op',v:matched});i+=matched.length;continue;}
  if('+-*/%<>=!~&^|?:(),[]'.indexOf(c)>=0){ toks.push({t:'op',v:c});i++;continue; }
  throw new xError(xErrPrefix(sess)+expr+': syntax error in expression (error token is "'+c+'")',1,false); }
 toks.push({t:'eof',v:''}); return toks; } function xArithParse(expr,sess){
 var toks=xArithTokens(expr,sess),pos=0; function peek(){return toks[pos];} function next(){return toks[pos++];}
 function isOp(v){var t=peek();return t.t==='op'&&t.v===v;} function expect(v){
  if(!isOp(v))throw new xError(xErrPrefix(sess)+expr+': syntax error in expression',1,false); pos++; }
 function parseComma(){ var left=parseAssign(); while(isOp(',')){pos++;left={op:',',a:left,b:parseAssign()};}
  return left; } var assignOps=['=','+=','-=','*=','/=','%=','<<=','>>=','&=','^=','|='];
 function parseAssign(){ var left=parseTernary(); var t=peek(); if(t.t==='op'&&assignOps.indexOf(t.v)>=0){
   pos++; if(left.op!=='var'&&left.op!=='elem'){
    throw new xError(xErrPrefix(sess)+expr+': attempted assignment to non-variable',1,false); }
   return{op:'assign',how:t.v,target:left,b:parseAssign()}; } return left; } function parseTernary(){
  var cond=parseOr(); if(isOp('?')){ pos++; var a=parseComma(); expect(':');
   return{op:'?:',a:cond,b:a,c:parseTernary()}; } return cond; } function binary(ops,sub){ return function(){
   var left=sub(); while(peek().t==='op'&&ops.indexOf(peek().v)>=0){ var op=next().v;
    left={op:op,a:left,b:sub()}; } return left; }; } var parseOr=binary(['||'],parseAnd);
 function parseAnd(){return binary(['&&'],parseBitor)();}
 function parseBitor(){return binary(['|'],parseBitxor)();}
 function parseBitxor(){return binary(['^'],parseBitand)();}
 function parseBitand(){return binary(['&'],parseEq)();}
 function parseEq(){return binary(['==','!='],parseRel)();}
 function parseRel(){return binary(['<','>','<=','>='],parseShift)();}
 function parseShift(){return binary(['<<','>>'],parseAdd)();}
 function parseAdd(){return binary(['+','-'],parseMul)();}
 function parseMul(){return binary(['*','/','%'],parsePower)();} function parsePower(){ var left=parseUnary();
  if(isOp('**')){ pos++; return{op:'**',a:left,b:parsePower()}; } return left; } function parseUnary(){
  var t=peek(); if(t.t==='op'&&['+','-','!','~'].indexOf(t.v)>=0){ pos++; return{op:'un'+t.v,a:parseUnary()}; }
  if(t.t==='op'&&(t.v==='++'||t.v==='--')){ pos++; var target=parseUnary();
   if(target.op!=='var'&&target.op!=='elem'){
    throw new xError(xErrPrefix(sess)+expr+': attempted assignment to non-variable',1,false); }
   return{op:'pre'+t.v,target:target}; } return parsePostfix(); } function parsePostfix(){
  var node=parsePrimary(); var t=peek(); if(t.t==='op'&&(t.v==='++'||t.v==='--')){ pos++;
   if(node.op!=='var'&&node.op!=='elem'){
    throw new xError(xErrPrefix(sess)+expr+': attempted assignment to non-variable',1,false); }
   return{op:'post'+t.v,target:node}; } return node; } function parsePrimary(){ var t=next();
  if(t.t==='num')return{op:'num',v:xArithNumber(t.v,sess)}; if(t.t==='str')return{op:'str',v:t.v};
  if(t.t==='name'){ if(isOp('[')){ pos++; var idx=parseComma(); expect(']');
    return{op:'elem',name:t.v,index:idx}; } return{op:'var',name:t.v}; } if(t.t==='op'&&t.v==='('){
   var inner=parseComma(); expect(')'); return inner; }
  throw new xError(xErrPrefix(sess)+expr+': syntax error in expression',1,false); } var ast=parseComma();
 if(peek().t!=='eof'){
  throw new xError(xErrPrefix(sess)+expr+': syntax error in expression (error token is "'+peek().v+'")',1,false);
 } return ast; } function xArithVarValue(name,sess,io,depth){ depth=depth||0; if(depth>32){
  throw new xError(xErrPrefix(sess)+name+': expression recursion level exceeded',1,false); }
 if(!xVarIsSet(sess,name)){ if(sess.setOpts.u){
   throw new xError(xErrPrefix(sess)+name+': unbound variable',1,true); } return 0; }
 var v=xGetVar(sess,name,io); if(v==null||String(v).trim()==='')return 0; var s=String(v).trim();
 if(/^[+-]?[0-9]+$/.test(s)||/^[+-]?0[xX][0-9A-Fa-f]+$/.test(s)||
   /^[0-9]+#[0-9A-Za-z@_]+$/.test(s)){ var sign=1; if(s[0]==='+')s=s.slice(1);
  else if(s[0]==='-'){sign=-1;s=s.slice(1);} return sign*xArithNumber(s,sess); }
 return xArithEvalAst(xArithParse(s,sess),sess,io,depth+1); } function xArithReadTarget(target,sess,io,depth){
 if(target.op==='var')return xArithVarValue(target.name,sess,io,depth); var a=xGetArray(sess,target.name,false);
 var idx=xArithEvalAst(target.index,sess,io,depth); if(!a){ if(sess.setOpts.u){
   throw new xError(xErrPrefix(sess)+target.name+': unbound variable',1,true); } return 0; }
 var key=String(idx); if(!a.assoc&&idx<0){ var keys=xArrayKeys(a); key=keys[keys.length+idx];
  if(key==null)return 0; } var v=a.map[key]; if(v==null)return 0;
 if(/^[+-]?[0-9]+$/.test(String(v).trim()))return parseInt(v,10);
 return xArithEvalAst(xArithParse(String(v),sess),sess,io,(depth||0)+1); }
function xArithWriteTarget(target,value,sess,io){ value=Math.trunc(value); if(target.op==='var'){
  xSetVar(sess,target.name,String(value),io); return value; } var a=xGetArray(sess,target.name,true);
 var idx=xArithEvalAst(target.index,sess,io,0); var key=String(idx); if(!a.assoc&&idx<0){
  var keys=xArrayKeys(a); key=keys[keys.length+idx]; if(key==null){
   throw new xError(xErrPrefix(sess)+target.name+': bad array subscript',1,false); } }
 if(sess.readonlyVars[target.name]){
  throw new xError(xErrPrefix(sess)+target.name+': readonly variable',1,false); } a.map[key]=String(value);
 return value; } function xArithEvalAst(node,sess,io,depth){ depth=depth||0;
 function ev(n){return xArithEvalAst(n,sess,io,depth);} switch(node.op){ case 'num':return node.v; case 'str':{
   if(/^[+-]?[0-9]+$/.test(node.v.trim()))return parseInt(node.v,10);
   if(xIsName(node.v.trim()))return xArithVarValue(node.v.trim(),sess,io,depth); return 0; }
  case 'var':return xArithVarValue(node.name,sess,io,depth);
  case 'elem':return xArithReadTarget(node,sess,io,depth); case ',':ev(node.a);return ev(node.b);
  case '?:':return ev(node.a)!==0?ev(node.b):ev(node.c); case '&&':return(ev(node.a)!==0&&ev(node.b)!==0)?1:0;
  case '||':return(ev(node.a)!==0||ev(node.b)!==0)?1:0; case 'assign':{ var rhs=ev(node.b);
   if(node.how==='=')return xArithWriteTarget(node.target,rhs,sess,io);
   var cur=xArithReadTarget(node.target,sess,io,depth); var val; switch(node.how){ case '+=':val=cur+rhs;break;
    case '-=':val=cur-rhs;break; case '*=':val=cur*rhs;break; case '/=':
     if(rhs===0)throw new xError(xErrPrefix(sess)+'division by 0',1,true); val=Math.trunc(cur/rhs);break;
    case '%=':
     if(rhs===0)throw new xError(xErrPrefix(sess)+'division by 0',1,true); val=cur%rhs;break;
    case '<<=':val=cur<<rhs;break; case '>>=':val=cur>>rhs;break; case '&=':val=cur&rhs;break;
    case '^=':val=cur^rhs;break; case '|=':val=cur|rhs;break; default:val=rhs; }
   return xArithWriteTarget(node.target,val,sess,io); } case 'pre++':case 'pre--':{
   var d1=node.op==='pre++'?1:-1; return xArithWriteTarget(node.target,
    xArithReadTarget(node.target,sess,io,depth)+d1,sess,io); } case 'post++':case 'post--':{
   var old=xArithReadTarget(node.target,sess,io,depth);
   xArithWriteTarget(node.target,old+(node.op==='post++'?1:-1),sess,io); return old; }
  case 'un+':return ev(node.a); case 'un-':return-ev(node.a); case 'un!':return ev(node.a)===0?1:0;
  case 'un~':return~ev(node.a); } var a=ev(node.a),b=ev(node.b); switch(node.op){ case '+':return a+b;
  case '-':return a-b; case '*':return a*b; case '/':
   if(b===0)throw new xError(xErrPrefix(sess)+'division by 0 (error token is "0")',1,true);
   return Math.trunc(a/b); case '%':
   if(b===0)throw new xError(xErrPrefix(sess)+'division by 0 (error token is "0")',1,true); return a%b;
  case '**':
   if(b<0)throw new xError(xErrPrefix(sess)+'exponent less than 0',1,false); return Math.pow(a,b);
  case '<<':return a<<b; case '>>':return a>>b; case '<':return a<b?1:0; case '>':return a>b?1:0;
  case '<=':return a<=b?1:0; case '>=':return a>=b?1:0; case '==':return a===b?1:0; case '!=':return a!==b?1:0;
  case '&':return a&b; case '^':return a^b; case '|':return a|b; }
 throw new xError(xErrPrefix(sess)+'syntax error in expression',1,false); } function xArithSync(expr,sess,io){
 expr=String(expr==null?'':expr).trim(); if(expr==='')return 0;
 return Math.trunc(xArithEvalAst(xArithParse(expr,sess),sess,io,0)); } async function xArith(expr,sess,io){
 var src=String(expr==null?'':expr); if(src.indexOf('$')>=0||src.indexOf('`')>=0){ var out='',i=0;
  while(i<src.length){ var c=src[i]; if(c==="'"||c==='"'){ var q=c;out+=c;i++;
    while(i<src.length&&src[i]!==q)out+=src[i++]; if(i<src.length)out+=src[i++]; continue; }
   if(c==='$'||c==='`'){ var r=await xExpandDollarAt(src,i,sess,io,false); if(r){
     var text=r.fields.map(function(f){ return f.map(function(ch){return ch.t;}).join(''); }).join(' ');
     out+='('+(text.trim()===''?'0':text)+')'; i=r.end;continue; } } out+=c;i++; } src=out; }
 return xArithSync(src,sess,io); }
/* ---------------- low-level scanners ---------------- */
function xScanQuote(src,i){ var q=src[i],n=src.length; i++; while(i<n){ var c=src[i]; if(q==="'"){
   if(c==="'")return i+1; i++;continue; } if(c==='\\'&&i+1<n&&'"\\$`\n'.indexOf(src[i+1])>=0){i+=2;continue;}
  if(c==='"')return i+1; if(c==='$'&&src[i+1]==='('){ var e1=xScanParenGroup(src,i+1); if(e1<0)return-1;
   i=e1;continue; } if(c==='$'&&src[i+1]==='{'){ var e2=xScanBraceGroup(src,i+1); if(e2<0)return-1;
   i=e2;continue; } if(c==='`'){ var e3=xScanBacktick(src,i); if(e3<0)return-1; i=e3;continue; } i++; }
 return-1; } function xScanBacktick(src,i){ var n=src.length; i++; while(i<n){
  if(src[i]==='\\'&&i+1<n&&'$`\\'.indexOf(src[i+1])>=0){i+=2;continue;} if(src[i]==='`')return i+1; i++; }
 return-1; } function xScanParenGroup(src,i){ var n=src.length,stack=['(']; i++; while(i<n){ var c=src[i];
  if(c==="'"||c==='"'){ if(c==="'"&&src[i-1]==='$'){} var e=xScanQuote(src,i); if(e<0)return-1; i=e;continue; }
  if(c==='`'){ var eb=xScanBacktick(src,i); if(eb<0)return-1; i=eb;continue; } if(c==='\\'){i+=2;continue;}
  if(c==='$'&&src[i+1]==='{'){ var eg=xScanBraceGroup(src,i+1); if(eg<0)return-1; i=eg;continue; }
  if(/[A-Za-z_]/.test(c)&&
    (i===0||/[\s;|&()]/.test(src[i-1]))){ var j=i; while(j<n&&/[A-Za-z0-9_]/.test(src[j]))j++;
   var word=src.slice(i,j); if(word==='case')stack.push('case');
   else if(word==='esac'&&stack[stack.length-1]==='case')stack.pop(); i=j;continue; } if(c==='('){
   if(stack[stack.length-1]!=='case')stack.push('('); i++;continue; } if(c===')'){
   if(stack[stack.length-1]==='case'){i++;continue;} stack.pop(); i++; if(!stack.length)return i; continue; }
  i++; } return-1; } function xScanBraceGroup(src,i){ var n=src.length,depth=0; while(i<n){ var c=src[i];
  if(c==="'"||c==='"'){ var e=xScanQuote(src,i); if(e<0)return-1; i=e;continue; } if(c==='`'){
   var eb=xScanBacktick(src,i); if(eb<0)return-1; i=eb;continue; } if(c==='\\'){i+=2;continue;}
  if(c==='$'&&src[i+1]==='('){ var ep=xScanParenGroup(src,i+1); if(ep<0)return-1; i=ep;continue; }
  if(c==='{')depth++;
  else if(c==='}'){ depth--; if(depth===0)return i+1; } i++; } return-1; } function xScanWord(src,i){
 var n=src.length,start=i; while(i<n){ var c=src[i]; if(c===' '||c==='\t'||c==='\r'||c==='\n'||
    c===';'||c==='&'||c==='|')break; if(c==='<'||c==='>'){ if(src[i+1]==='('){ var ep=xScanParenGroup(src,i+1);
    if(ep<0)throw new xSyntax('unexpected EOF in process substitution',true); i=ep;continue; } break; }
  if(c==='('){ var soFar=src.slice(start,i); if(/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=$/.test(soFar)){
    var ea=xScanParenGroup(src,i); if(ea<0)throw new xSyntax('unexpected EOF in array assignment',true);
    i=ea;continue; } break; } if(c===')')break; if((c==='@'||c==='*'||c==='+'||c==='?'||
    (c==='!'&&i>start))&&src[i+1]==='('){ var ex=xScanParenGroup(src,i+1);
   if(ex<0)throw new xSyntax('unexpected EOF in pattern',true); i=ex;continue; } if(c==="'"||c==='"'){
   var eq=xScanQuote(src,i); if(eq<0)throw new xSyntax('unexpected EOF while looking for matching '+c,true);
   i=eq;continue; } if(c==='`'){ var eb=xScanBacktick(src,i);
   if(eb<0)throw new xSyntax('unexpected EOF in command substitution',true); i=eb;continue; } if(c==='\\'){
   if(i+1>=n)throw new xSyntax('unexpected EOF after backslash',true); i+=2;continue; } if(c==='$'){
   var nx=src[i+1]; if(nx==='('){ var ep2=xScanParenGroup(src,i+1);
    if(ep2<0)throw new xSyntax('unexpected EOF in command substitution',true); i=ep2;continue; } if(nx==='{'){
    var eg=xScanBraceGroup(src,i+1); if(eg<0)throw new xSyntax('unexpected EOF in parameter expansion',true);
    i=eg;continue; } if(nx==="'"||nx==='"'){ var eq2=xScanQuote(src,i+1);
    if(eq2<0)throw new xSyntax('unexpected EOF in quoted string',true); i=eq2;continue; } if(nx==='['){
    var depth=0,j=i+1; while(j<n){ if(src[j]==='[')depth++;
     else if(src[j]===']'){depth--;if(!depth){j++;break;}} j++; }
    if(depth)throw new xSyntax('unexpected EOF in arithmetic expansion',true); i=j;continue; } i++;continue; }
  i++; } return i; } function xScanTest2(src,i){ var n=src.length,j=i+2; while(j<n){ var c=src[j];
  if(c==="'"||c==='"'){ var e=xScanQuote(src,j); if(e<0)throw new xSyntax('unexpected EOF in [[ ]]',true);
   j=e;continue; } if(c==='`'){ var eb=xScanBacktick(src,j);
   if(eb<0)throw new xSyntax('unexpected EOF in [[ ]]',true); j=eb;continue; } if(c==='\\'){j+=2;continue;}
  if(c==='$'&&src[j+1]==='('){ var ep=xScanParenGroup(src,j+1);
   if(ep<0)throw new xSyntax('unexpected EOF in [[ ]]',true); j=ep;continue; } if(c==='$'&&src[j+1]==='{'){
   var eg=xScanBraceGroup(src,j+1); if(eg<0)throw new xSyntax('unexpected EOF in [[ ]]',true); j=eg;continue; }
  if(c===']'&&src[j+1]===']'&&
    /[\s]/.test(src[j-1]||' ')&&
    (j+2>=n||/[\s;|&<>()]/.test(src[j+2]))){ return{inner:src.slice(i+2,j),end:j+2}; } j++; }
 throw new xSyntax('unexpected EOF in [[ ]]',true); } function xScanArithCmd(src,i){
 var n=src.length,j=i+2,depth=0; while(j<n){ var c=src[j]; if(c==="'"||c==='"'){ var e=xScanQuote(src,j);
   if(e<0)throw new xSyntax('unexpected EOF in (( ))',true); j=e;continue; } if(c==='\\'){j+=2;continue;}
  if(c==='$'&&src[j+1]==='('){ var ep=xScanParenGroup(src,j+1);
   if(ep<0)throw new xSyntax('unexpected EOF in (( ))',true); j=ep;continue; } if(c==='$'&&src[j+1]==='{'){
   var eg=xScanBraceGroup(src,j+1); if(eg<0)throw new xSyntax('unexpected EOF in (( ))',true); j=eg;continue; }
  if(c==='(')depth++;
  else if(c===')'){ if(depth>0)depth--;
   else if(src[j+1]===')'){ return{inner:src.slice(i+2,j),end:j+2}; } else {
    throw new xSyntax('syntax error near unexpected token `)\'',false,')'); } } j++; }
 throw new xSyntax('unexpected EOF in (( ))',true); }
/* ---------------- lexer ---------------- */
function xLex(src){ var toks=[],i=0,n=src.length,line=1; var expectCommand=true; var pendingRedir=null;
 var heredocs=[]; var prevWord=null; function push(tok){ tok.line=line; toks.push(tok); return tok; }
 function noteWord(raw){ if(pendingRedir){ var pr=pendingRedir; pendingRedir=null;
   if(pr.tok.op==='<<'||pr.tok.op==='<<-'){ var quoted=/['"\\]/.test(raw);
    var delim=raw.replace(/'([^']*)'/g,'$1')
           .replace(/"([^"]*)"/g,'$1')
           .replace(/\\(.)/g,'$1'); heredocs.push({tok:pr.tok,delim:delim,
     strip:pr.tok.op==='<<-',quoted:quoted}); } expectCommand=pr.savedExpect; prevWord=raw; return; }
  if(expectCommand&&
    ['if','elif','then','else','while','until','do','{','!', 'time','for','select'].indexOf(raw)>=0){
   expectCommand=true; } else { expectCommand=false; } prevWord=raw; } while(i<n){ var c=src[i];
  if(c===' '||c==='\t'||c==='\r'){i++;continue;} if(c==='\\'&&src[i+1]==='\n'){i+=2;line++;continue;}
  if(c==='#'){ while(i<n&&src[i]!=='\n')i++; continue; } if(c==='\n'){ push({t:'op',v:'\n'}); i++;line++;
   expectCommand=true;prevWord=null; while(heredocs.length){ var hd=heredocs.shift(); var body='',found=false;
    while(i<n){ var nl=src.indexOf('\n',i); var text=nl<0?src.slice(i):src.slice(i,nl);
     var cmp=hd.strip?text.replace(/^\t+/,''):text; i=nl<0?n:nl+1; line++;
     if(cmp.replace(/\r$/,'')===hd.delim){found=true;break;} body+=(hd.strip?text.replace(/^\t+/,''):text)+'\n';
     if(nl<0)break; } if(!found){
     throw new xSyntax('warning: here-document delimited by end-of-file (wanted `'+hd.delim+'\')',true); }
    hd.tok.heredoc={body:body,quoted:hd.quoted,delim:hd.delim}; } continue; }
  if(expectCommand&&!pendingRedir&&c==='['&&src[i+1]==='['&&
    /[\s(!]/.test(src[i+2]||' ')){ var t2=xScanTest2(src,i);
   line+=(src.slice(i,t2.end).match(/\n/g)||[]).length; push({t:'test2',raw:t2.inner,start:i,end:t2.end});
   i=t2.end;expectCommand=false;prevWord=null; continue; }
  if(expectCommand&&!pendingRedir&&c==='('&&src[i+1]==='('){ var ac=null;
   try {ac=xScanArithCmd(src,i);} catch(e){ac=null;} var isArith=false; if(ac){ var inner=ac.inner;
    if(prevWord==='for')isArith=true;
    else if(!/[;\n]/.test(inner))isArith=true;
    else if(/^\s*[^;\n]*;[^;\n]*;[^;\n]*$/.test(inner)&&
        !/\b(echo|printf|cd|ls|cat|read|return|break|continue)\b/.test(inner)){ isArith=false; } } if(isArith){
    line+=(src.slice(i,ac.end).match(/\n/g)||[]).length; push({t:'arith',raw:ac.inner,start:i,end:ac.end});
    i=ac.end;expectCommand=false;prevWord=null; continue; } } var three=src.substr(i,3),two=src.substr(i,2);
  if(three===';;&'){ push({t:'op',v:';;&'});i+=3;expectCommand=true;continue; }
  if(two===';&'||two===';;'||two==='&&'||two==='||'||
    two==='|&'){ push({t:'op',v:two});i+=2;expectCommand=true;prevWord=null; continue; }
  if(c===';'||c==='&'&&src[i+1]!=='>'||c==='|'){ if(!(c==='&'&&src[i+1]==='>')){
    push({t:'op',v:c});i++;expectCommand=true;prevWord=null; continue; } } if(c==='('||c===')'){
   push({t:'op',v:c});i++; var nt=toks.length; if(c===')'&&nt>=3&&toks[nt-2].v==='('&&
     toks[nt-3].t==='word'){ expectCommand=true; } else { expectCommand=c==='('; } prevWord=null; continue; }
  if(c==='!'&&expectCommand&&!pendingRedir&&
    /[\s(\n]/.test(src[i+1]||' ')){ push({t:'op',v:'!'});i++;expectCommand=true;continue; } var redirMatch=null;
  var rest=src.slice(i); var mFd=rest.match(/^([0-9]+)(>>|>\||<>|>&|>|<<<|<<-|<<|<&|<)/);
  var mVar=rest.match(/^\{([A-Za-z_][A-Za-z0-9_]*)\}(>>|>\||<>|>&|>|<<<|<<-|<<|<&|<)/);
  var mAmp=rest.match(/^(&>>|&>)/); var mPlain=rest.match(/^(>>|>\||<>|>&|>|<<<|<<-|<<|<&|<)(?!\()/);
  if(mFd)redirMatch={fd:parseInt(mFd[1],10),op:mFd[2],len:mFd[0].length};
  else if(mVar)redirMatch={fdVar:mVar[1],op:mVar[2],len:mVar[0].length};
  else if(mAmp)redirMatch={fd:null,op:mAmp[1],len:mAmp[0].length};
  else if(mPlain)redirMatch={fd:null,op:mPlain[1],len:mPlain[0].length}; if(redirMatch){
   var rtok=push({t:'redir',fd:redirMatch.fd, fdVar:redirMatch.fdVar||null,op:redirMatch.op});
   i+=redirMatch.len; pendingRedir={tok:rtok,savedExpect:expectCommand}; continue; } var end=xScanWord(src,i);
  if(end===i){ throw new xSyntax('syntax error near unexpected token `'+c+'\'',false,c); }
  var raw=src.slice(i,end); line+=(raw.match(/\n/g)||[]).length; push({t:'word',raw:raw,start:i,end:end});
  i=end; noteWord(raw); } if(heredocs.length){ throw new xSyntax('unexpected EOF in here-document',true); }
 if(pendingRedir){ throw new xSyntax('syntax error near unexpected token `newline\'',true); }
 push({t:'eof',v:''}); return toks; }
/* ---------------- parser ---------------- */
function xParser(toks,src){ return{toks:toks,i:0,src:src||''}; }
function xPeek(p,ahead){return p.toks[p.i+(ahead||0)]||{t:'eof',v:''};} function xNext(p){return p.toks[p.i++];}
function xIsOp(p,v){var t=xPeek(p);return t.t==='op'&&t.v===v;}
function xIsWord(p,v){var t=xPeek(p);return t.t==='word'&&t.raw===v;} function xUnexpected(p){ var t=xPeek(p);
 if(t.t==='eof'){ return new xSyntax('syntax error: unexpected end of file',true); }
 var name=t.t==='word'?t.raw:(t.v||t.op||t.t);
 return new xSyntax('syntax error near unexpected token `'+name+'\'',false,name); } function xSkipSep(p){
 while(xIsOp(p,';')||xIsOp(p,'\n'))xNext(p); } function xSkipNl(p){ while(xIsOp(p,'\n'))xNext(p); }
function xExpectWord(p,w){ if(!xIsWord(p,w))throw xUnexpected(p); xNext(p); } function xParseRedirects(p){
 var redirs=[]; while(xPeek(p).t==='redir'){ var r=xNext(p); var target=xPeek(p);
  if(target.t!=='word')throw xUnexpected(p); xNext(p); redirs.push({fd:r.fd,fdVar:r.fdVar,op:r.op,
   target:target.raw,heredoc:r.heredoc||null,line:r.line}); } return redirs; } function xParseList(p,stopWords){
 var items=[]; xSkipSep(p); while(true){ var t=xPeek(p); if(t.t==='eof')break;
  if(t.t==='op'&&(t.v===')'||t.v===';;'||t.v===';&'||
    t.v===';;&'))break; if(t.t==='word'&&stopWords&&stopWords.indexOf(t.raw)>=0)break; var node=xParseAndOr(p);
  var bg=false; if(xIsOp(p,'&')){xNext(p);bg=true;} items.push({node:node,bg:bg,line:node.line});
  var after=xPeek(p); if(after.t==='op'&&(after.v===';'||after.v==='\n')){ xSkipSep(p);
  } else if(after.t==='eof'||
    (after.t==='op'&&(after.v===')'||after.v===';;'||
    after.v===';&'||after.v===';;&'))||
    (after.t==='word'&&stopWords&&stopWords.indexOf(after.raw)>=0)){ } else if(bg){ } else {
   throw xUnexpected(p); } } return{kind:'list',items:items}; } function xParseAndOr(p){
 var parts=[{op:null,node:xParsePipeline(p)}]; while(xIsOp(p,'&&')||xIsOp(p,'||')){ var op=xNext(p).v;
  xSkipNl(p); parts.push({op:op,node:xParsePipeline(p)}); }
 return{kind:'andor',parts:parts,line:parts[0].node.line}; } function xParsePipeline(p){
 var negate=false,timeIt=false,line=xPeek(p).line||1; while(xIsOp(p,'!')){xNext(p);negate=!negate;xSkipNl(p);}
 if(xIsWord(p,'time')){ var after=xPeek(p,1); if(after.t==='word'||after.t==='test2'||after.t==='arith'||
    (after.t==='op'&&(after.v==='('||after.v==='!'))||
    after.t==='redir'){ xNext(p);timeIt=true; if(xIsWord(p,'-p'))xNext(p);
   while(xIsOp(p,'!')){xNext(p);negate=!negate;} } } var cmds=[xParseCommand(p)]; var pipeErr=[false];
 while(xIsOp(p,'|')||xIsOp(p,'|&')){ pipeErr.push(xNext(p).v==='|&'); xSkipNl(p); while(xIsOp(p,'!')){xNext(p);}
  cmds.push(xParseCommand(p)); } return{kind:'pipeline',cmds:cmds,pipeErr:pipeErr,
  negate:negate,time:timeIt,line:line}; } function xParseCommand(p){ var t=xPeek(p); var line=t.line||1;
 var leading=[]; if(t.t==='redir'){ leading=xParseRedirects(p); t=xPeek(p);
  if(t.t==='eof'||(t.t==='op'&&[';','\n','&','&&','||','|','|&',')',';;',';&',';;&'].indexOf(t.v)>=0)){
   return{kind:'simple',words:[],redirects:leading,line:line}; } if(t.t==='test2'||t.t==='arith'){
   var nd=xParseCommand(p); nd.redirects=leading.concat(nd.redirects||[]); return nd; }
  return xParseSimple(p,leading,line); } if(t.t==='test2'){ xNext(p);
  return{kind:'test2',raw:t.raw,redirects:xParseRedirects(p),line:line}; } if(t.t==='arith'){ xNext(p);
  return{kind:'arith',raw:t.raw,redirects:xParseRedirects(p),line:line}; } if(t.t==='op'&&t.v==='('){ xNext(p);
  var body=xParseList(p,[]); if(!body.items.length)throw xUnexpected(p); if(!xIsOp(p,')'))throw xUnexpected(p);
  xNext(p); return{kind:'subshell',body:body,redirects:xParseRedirects(p),line:line}; } if(t.t==='word'){
  switch(t.raw){ case 'if':return xParseIf(p); case 'for':return xParseFor(p);
   case 'while':case 'until':return xParseWhile(p); case 'case':return xParseCase(p);
   case 'select':return xParseSelect(p); case 'function':return xParseFunctionKw(p); case '{':{ xNext(p);
    var gbody=xParseList(p,['}']); if(!gbody.items.length)throw xUnexpected(p); xExpectWord(p,'}');
    return{kind:'group',body:gbody,redirects:xParseRedirects(p),line:line}; }
   case 'then':case 'else':case 'elif':case 'fi':case 'do':
   case 'done':case 'esac':case '}':
    throw xUnexpected(p); } } return xParseSimple(p,[],line); } function xParseSimple(p,leading,line){
 var words=[],redirects=leading.slice(); while(true){ var t=xPeek(p);
  if(t.t==='word'){words.push(xNext(p).raw);continue;} if(t.t==='redir'){
   redirects=redirects.concat(xParseRedirects(p)); continue; } break; } if(words.length===1&&!redirects.length&&
   xIsName(words[0])&&xIsOp(p,'(')&&
   xPeek(p,1).t==='op'&&xPeek(p,1).v===')'){ xNext(p);xNext(p); xSkipNl(p); var bodyStart=xPeek(p);
  var body=xParseCommand(p); if(body.kind==='simple'){ throw new xSyntax('syntax error near unexpected token `'+
    (body.words[0]||'')+'\'',false,body.words[0]); } var bodyText=''; if(bodyStart.start!=null&&p.src){
   bodyText=p.src.slice(bodyStart.start,xPeek(p).start||p.src.length).trim(); }
  return{kind:'funcdef',name:words[0],body:body, bodyText:bodyText,redirects:[],line:line}; }
 if(!words.length&&!redirects.length)throw xUnexpected(p);
 return{kind:'simple',words:words,redirects:redirects,line:line}; } function xParseIf(p){
 var line=xNext(p).line; var branches=[]; var cond=xParseList(p,['then']);
 if(!cond.items.length)throw xUnexpected(p); xExpectWord(p,'then');
 branches.push({cond:cond,body:xParseList(p,['elif','else','fi'])});
 if(!branches[0].body.items.length)throw xUnexpected(p); while(xIsWord(p,'elif')){ xNext(p);
  var c=xParseList(p,['then']); if(!c.items.length)throw xUnexpected(p); xExpectWord(p,'then');
  var b=xParseList(p,['elif','else','fi']); if(!b.items.length)throw xUnexpected(p);
  branches.push({cond:c,body:b}); } var elseBody=null; if(xIsWord(p,'else')){ xNext(p);
  elseBody=xParseList(p,['fi']); if(!elseBody.items.length)throw xUnexpected(p); } xExpectWord(p,'fi');
 return{kind:'if',branches:branches,elseBody:elseBody, redirects:xParseRedirects(p),line:line}; }
function xParseFor(p){ var line=xNext(p).line; xSkipNl(p); if(xPeek(p).t==='arith'){ var raw=xNext(p).raw;
  var parts=xSplitArithHeader(raw); xSkipSep(p); xExpectWord(p,'do'); var abody=xParseList(p,['done']);
  if(!abody.items.length)throw xUnexpected(p); xExpectWord(p,'done');
  return{kind:'forarith',init:parts[0],cond:parts[1],step:parts[2],
   body:abody,redirects:xParseRedirects(p),line:line}; } var varTok=xPeek(p);
 if(varTok.t!=='word'||!xIsName(varTok.raw))throw xUnexpected(p); xNext(p); var words=null; var save=p.i;
 xSkipNl(p); if(xIsWord(p,'in')){ xNext(p); words=[]; while(xPeek(p).t==='word')words.push(xNext(p).raw);
 } else { p.i=save; } xSkipSep(p); xExpectWord(p,'do'); var body=xParseList(p,['done']);
 if(!body.items.length)throw xUnexpected(p); xExpectWord(p,'done');
 return{kind:'for',varName:varTok.raw,words:words,body:body, redirects:xParseRedirects(p),line:line}; }
function xSplitArithHeader(raw){ var parts=[],depth=0,cur=''; for(var i=0;i<raw.length;i++){ var c=raw[i];
  if(c==='('||c==='[')depth++; if(c===')'||c===']')depth--;
  if(c===';'&&depth===0){parts.push(cur);cur='';continue;} cur+=c; } parts.push(cur);
 while(parts.length<3)parts.push(''); return parts.slice(0,3); } function xParseWhile(p){ var kw=xNext(p);
 var until=kw.raw==='until'; var cond=xParseList(p,['do']); if(!cond.items.length)throw xUnexpected(p);
 xExpectWord(p,'do'); var body=xParseList(p,['done']); if(!body.items.length)throw xUnexpected(p);
 xExpectWord(p,'done'); return{kind:'while',until:until,cond:cond,body:body,
  redirects:xParseRedirects(p),line:kw.line}; } function xParseSelect(p){ var line=xNext(p).line;
 var varTok=xPeek(p); if(varTok.t!=='word'||!xIsName(varTok.raw))throw xUnexpected(p); xNext(p); var words=null;
 var save=p.i; xSkipNl(p); if(xIsWord(p,'in')){ xNext(p); words=[];
  while(xPeek(p).t==='word')words.push(xNext(p).raw); } else p.i=save; xSkipSep(p); xExpectWord(p,'do');
 var body=xParseList(p,['done']); if(!body.items.length)throw xUnexpected(p); xExpectWord(p,'done');
 return{kind:'select',varName:varTok.raw,words:words,body:body, redirects:xParseRedirects(p),line:line}; }
function xParseCase(p){ var line=xNext(p).line; xSkipNl(p); var wordTok=xPeek(p);
 if(wordTok.t!=='word')throw xUnexpected(p); xNext(p); xSkipSep(p); if(xIsWord(p,'in'))xNext(p); xSkipSep(p);
 var arms=[]; while(!xIsWord(p,'esac')){ if(xPeek(p).t==='eof')throw xUnexpected(p); if(xIsOp(p,'('))xNext(p);
  var pats=[]; while(true){ var pt=xPeek(p); if(pt.t!=='word')throw xUnexpected(p); pats.push(xNext(p).raw);
   if(xIsOp(p,'|')){xNext(p);continue;} break; } if(!xIsOp(p,')'))throw xUnexpected(p); xNext(p);
  var body=xParseList(p,['esac']); var term=null; var tt=xPeek(p);
  if(tt.t==='op'&&(tt.v===';;'||tt.v===';&'||tt.v===';;&')){ term=xNext(p).v; }
  arms.push({pats:pats,body:body,term:term}); xSkipSep(p); } xNext(p);
 return{kind:'case',word:wordTok.raw,arms:arms, redirects:xParseRedirects(p),line:line}; }
function xParseFunctionKw(p){ var line=xNext(p).line; var nameTok=xPeek(p);
 if(nameTok.t!=='word')throw xUnexpected(p); xNext(p); if(xIsOp(p,'(')&&xPeek(p,1).v===')'){xNext(p);xNext(p);}
 xSkipNl(p); var bodyStart=xPeek(p); var body=xParseCommand(p); var bodyText='';
 if(bodyStart.start!=null&&p.src){ bodyText=p.src.slice(bodyStart.start,xPeek(p).start||p.src.length).trim(); }
 return{kind:'funcdef',name:nameTok.raw,body:body, bodyText:bodyText,redirects:[],line:line}; }
function xParse(src){ var toks=xLex(src); var p=xParser(toks,src); var list=xParseList(p,[]);
 if(xPeek(p).t!=='eof')throw xUnexpected(p); return list; }
/* ---------------- expansion ---------------- */
function xChunk(text,split,glob,keep){ return{t:String(text),split:!!split,glob:!!glob,keep:!!keep}; }
function xAnsiC(s){ var out='',i=0; while(i<s.length){ var c=s[i];
  if(c!=='\\'||i+1>=s.length){out+=c;i++;continue;} var e=s[i+1];
  var simple={a:'\x07',b:'\b',e:'\x1b',E:'\x1b',f:'\f', n:'\n',r:'\r',t:'\t',v:'\v','\\':'\\',"'":"'",
   '"':'"','?':'?'}; if(simple[e]!=null){out+=simple[e];i+=2;continue;} if(e==='x'){
   var hex=s.substr(i+2,2).match(/^[0-9A-Fa-f]{1,2}/);
   if(hex){out+=String.fromCharCode(parseInt(hex[0],16));i+=2+hex[0].length;continue;} } if(e==='u'||e==='U'){
   var len=e==='u'?4:8; var uhex=s.substr(i+2,len).match(/^[0-9A-Fa-f]+/); if(uhex){
    out+=String.fromCodePoint(parseInt(uhex[0],16)); i+=2+uhex[0].length;continue; } }
  if(e==='c'&&i+2<s.length){ out+=String.fromCharCode(s.charCodeAt(i+2)&0x1f); i+=3;continue; }
  if(/[0-7]/.test(e)){ var oct=s.substr(i+1,3).match(/^[0-7]{1,3}/)[0];
   out+=String.fromCharCode(parseInt(oct,8)&0xff); i+=1+oct.length;continue; } out+='\\'+e;i+=2; } return out; }
function xBraceExpand(raw,sess){ if(sess.setOpts.braceexpand===false)return[raw]; var n=raw.length;
 for(var i=0;i<n;i++){ var c=raw[i]; if(c==="'"||c==='"'){ var e=xScanQuote(raw,i); if(e<0)return[raw];
   i=e-1;continue; } if(c==='\\'){i++;continue;} if(c==='$'&&(raw[i+1]==='('||raw[i+1]==='{')){
   var eg=raw[i+1]==='('?xScanParenGroup(raw,i+1)
                 :xScanBraceGroup(raw,i+1); if(eg<0)return[raw]; i=eg-1;continue; } if(c!=='{')continue;
  var depth=0,j=i,close=-1; while(j<n){ var cj=raw[j]; if(cj==="'"||cj==='"'){ var eq=xScanQuote(raw,j);
    if(eq<0)break; j=eq;continue; } if(cj==='\\'){j+=2;continue;}
   if(cj==='$'&&(raw[j+1]==='('||raw[j+1]==='{')){ var eg2=raw[j+1]==='('?xScanParenGroup(raw,j+1)
                  :xScanBraceGroup(raw,j+1); if(eg2<0)break; j=eg2;continue; } if(cj==='{')depth++;
   else if(cj==='}'){depth--;if(!depth){close=j;break;}} j++; } if(close<0)return[raw];
  var inner=raw.slice(i+1,close); var alts=xBraceAlts(inner); if(!alts)continue;
  var pre=raw.slice(0,i),post=raw.slice(close+1); var out=[]; alts.forEach(function(alt){
   xBraceExpand(pre+alt+post,sess).forEach(function(x){out.push(x);}); }); return out; } return[raw]; }
function xBraceAlts(inner){ var m=inner.match(/^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/); if(m){
  var a=parseInt(m[1],10),b=parseInt(m[2],10); var step=m[3]?Math.abs(parseInt(m[3],10)):1; if(!step)step=1;
  var pad=0; [m[1],m[2]].forEach(function(s){ var digits=s.replace(/^-/,'');
   if(digits.length>1&&digits[0]==='0')pad=Math.max(pad,digits.length); }); var out=[],dir=a<=b?1:-1;
  for(var v=a;dir>0?v<=b:v>=b;v+=dir*step){ var s=String(Math.abs(v)); if(pad) while(s.length<pad)s='0'+s;
   out.push((v<0?'-':'')+s); if(out.length>10000)break; } return out; }
 m=inner.match(/^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/); if(m){
  var ca=m[1].charCodeAt(0),cb=m[2].charCodeAt(0); var st=m[3]?Math.abs(parseInt(m[3],10)):1; if(!st)st=1;
  var res=[],d=ca<=cb?1:-1; for(var cc=ca;d>0?cc<=cb:cc>=cb;cc+=d*st){ res.push(String.fromCharCode(cc)); }
  return res; } var parts=[],depth=0,cur='',found=false; for(var i=0;i<inner.length;i++){ var c=inner[i];
  if(c==="'"||c==='"'){ var e=xScanQuote(inner,i); if(e<0)return null; cur+=inner.slice(i,e);i=e-1;continue; }
  if(c==='\\'){cur+=inner.substr(i,2);i++;continue;} if(c==='$'&&(inner[i+1]==='('||inner[i+1]==='{')){
   var eg=inner[i+1]==='('?xScanParenGroup(inner,i+1)
                  :xScanBraceGroup(inner,i+1); if(eg<0)return null; cur+=inner.slice(i,eg);i=eg-1;continue; }
  if(c==='{')depth++; if(c==='}')depth--; if(c===','&&depth===0){parts.push(cur);cur='';found=true;continue;}
  cur+=c; } if(!found)return null; parts.push(cur); return parts; } function xTildeHome(sess,user){
 if(user==='')return sess.vars.HOME||'/'; if(user==='+')return sess.cwd;
 if(user==='-')return sess.vars.OLDPWD||'';
 if(user==='root')return sess.vars.USER==='root'?(sess.vars.HOME||'/'):'/root';
 if(user===sess.vars.USER)return sess.vars.HOME||'/'; var p='/home/'+user; if(vfsStat(p))return p; return null;
} async function xExpandChunks(raw,sess,io,opts){ opts=opts||{}; var fields=[[]];
 function appendChunk(ch){fields[fields.length-1].push(ch);} function appendFields(newFields){
  if(!newFields.length)return; newFields[0].forEach(appendChunk);
  for(var k=1;k<newFields.length;k++)fields.push(newFields[k].slice()); } var src=String(raw),i=0,n=src.length;
 if(opts.tilde!==false&&src[0]==='~'){ var tm=src.match(/^~([A-Za-z0-9_+-]*)(?=\/|$)/)||
   (opts.tildeColon?src.match(/^~([A-Za-z0-9_+-]*)(?=:)/):null); if(tm){ var home=xTildeHome(sess,tm[1]);
   if(home!=null){ appendChunk(xChunk(home,false,false,true)); i=tm[0].length; } } } var lit='';
 function flushLit(){ if(lit){appendChunk(xChunk(lit,false,true,false));lit='';} } while(i<n){ var c=src[i];
  if(c==="'"){ flushLit(); var e=xScanQuote(src,i);
   if(e<0)throw new xSyntax('unexpected EOF in quoted string',true);
   appendChunk(xChunk(src.slice(i+1,e-1),false,false,true)); i=e;continue; }
  if(c==='"'||(c==='$'&&src[i+1]==='"')){ flushLit(); var start=c==='"'?i:i+1; var e2=xScanQuote(src,start);
   if(e2<0)throw new xSyntax('unexpected EOF in quoted string',true); var inner=src.slice(start+1,e2-1);
   var sub=await xExpandDoubleQuoted(inner,sess,io); appendFields(sub); i=e2;continue; }
  if(c==='$'&&src[i+1]==="'"){ flushLit(); var e3=xScanQuote(src,i+1);
   if(e3<0)throw new xSyntax('unexpected EOF in quoted string',true);
   appendChunk(xChunk(xAnsiC(src.slice(i+2,e3-1)),false,false,true)); i=e3;continue; } if(c==='\\'){ flushLit();
   if(src[i+1]==='\n'){i+=2;continue;} if(i+1<n)appendChunk(xChunk(src[i+1],false,false,true)); i+=2;continue; }
  if((c==='<'||c==='>')&&src[i+1]==='('){ flushLit(); var ep=xScanParenGroup(src,i+1);
   if(ep<0)throw new xSyntax('unexpected EOF in process substitution',true); var cmdSrc=src.slice(i+2,ep-1);
   var path=await xProcessSub(c,cmdSrc,sess,io); appendChunk(xChunk(path,false,false,true)); i=ep;continue; }
  if(c==='$'||c==='`'){ var r=await xExpandDollarAt(src,i,sess,io,false);
   if(r){flushLit();appendFields(r.fields);i=r.end;continue;} lit+=c;i++;continue; } lit+=c;i++; } flushLit();
 return fields; } async function xExpandDoubleQuoted(inner,sess,io){ var fields=[[]];
 function appendChunk(ch){fields[fields.length-1].push(ch);} function appendFields(newFields){
  if(!newFields.length)return; newFields[0].forEach(appendChunk);
  for(var k=1;k<newFields.length;k++)fields.push(newFields[k].slice()); }
 var i=0,n=inner.length,lit='',sawAny=false; function flushLit(){
  if(lit){appendChunk(xChunk(lit,false,false,true));lit='';sawAny=true;} } while(i<n){ var c=inner[i];
  if(c==='\\'&&i+1<n&&'"\\$`\n'.indexOf(inner[i+1])>=0){ if(inner[i+1]!=='\n')lit+=inner[i+1]; i+=2;continue; }
  if(c==='$'||c==='`'){ var r=await xExpandDollarAt(inner,i,sess,io,true);
   if(r){flushLit();appendFields(r.fields);sawAny=true;i=r.end;continue;} lit+=c;i++;continue; } lit+=c;i++; }
 flushLit(); if(!sawAny&&fields.length===1&&!fields[0].length){ fields[0].push(xChunk('',false,false,true)); }
 return fields; } function xValueFields(values,sess,quoted,joinStar){
 var ifs=sess.vars.IFS==null?' \t\n':sess.vars.IFS; var joiner=ifs.length?ifs[0]:''; if(joinStar){
  return[[xChunk(values.join(joiner),!quoted,!quoted,quoted)]]; } if(!values.length){
  return quoted?[]:[[xChunk('',true,true,false)]]; } return values.map(function(v){
  return[xChunk(v,!quoted,!quoted,quoted)]; }); } async function xExpandDollarAt(src,i,sess,io,quoted){
 var c=src[i]; if(c==='`'){ var eb=xScanBacktick(src,i);
  if(eb<0)throw new xSyntax('unexpected EOF in command substitution',true); var inner=src.slice(i+1,eb-1)
   .replace(/\\([`$\\])/g,'$1'); var out=await xCommandSub(inner,sess,io);
  return{fields:[[xChunk(out,!quoted,!quoted,quoted)]],end:eb}; } if(c!=='$')return null; var nx=src[i+1];
 if(nx==='('){ if(src[i+2]==='('){ try { var ac=xScanArithCmd(src,i+1); var val=await xArith(ac.inner,sess,io);
    return{fields:[[xChunk(String(val),!quoted,!quoted,quoted)]], end:ac.end}; } catch(e){
    if(e&&e.isShxError)throw e; } } var ep=xScanParenGroup(src,i+1);
  if(ep<0)throw new xSyntax('unexpected EOF in command substitution',true); var cmd=src.slice(i+2,ep-1);
  var out2=await xCommandSub(cmd,sess,io); return{fields:[[xChunk(out2,!quoted,!quoted,quoted)]],end:ep}; }
 if(nx==='{'){ var eg=xScanBraceGroup(src,i+1);
  if(eg<0)throw new xSyntax('unexpected EOF in parameter expansion',true);
  var fields=await xExpandParam(src.slice(i+2,eg-1),sess,io,quoted); return{fields:fields,end:eg}; }
 if(nx==='['){ var depth=0,j=i+1; while(j<src.length){ if(src[j]==='[')depth++;
   else if(src[j]===']'){depth--;if(!depth)break;} j++; } var aval=await xArith(src.slice(i+2,j),sess,io);
  return{fields:[[xChunk(String(aval),!quoted,!quoted,quoted)]], end:j+1}; } if(nx==="'"||nx==='"'){
  var eq=xScanQuote(src,i+1); if(eq<0)throw new xSyntax('unexpected EOF in quoted string',true);
  var text=nx==="'"?xAnsiC(src.slice(i+2,eq-1))
             :src.slice(i+2,eq-1); return{fields:[[xChunk(text,false,false,true)]],end:eq}; }
 if(nx&&/[A-Za-z_]/.test(nx)){ var k=i+1; while(k<src.length&&/[A-Za-z0-9_]/.test(src[k]))k++;
  var name=src.slice(i+1,k); return{fields:await xParamValueFields(name,null,sess,io,quoted), end:k}; }
 if(nx&&/[0-9@*#?$!_-]/.test(nx)){ return{fields:await xParamValueFields(nx,null,sess,io,quoted), end:i+2}; }
 return null; } async function xParamValueFields(name,subscript,sess,io,quoted){ if(name==='@'||name==='*'){
  return xValueFields(sess.positional.slice(),sess,quoted,name==='*'); } if(/^[0-9]+$/.test(name)){
  var idx=parseInt(name,10); var v=idx===0?(sess.zero||'sh'):sess.positional[idx-1]; if(v==null){
   if(sess.setOpts.u&&idx>0){ throw new xError(xErrPrefix(sess)+name+': unbound variable',1,true); } v=''; }
  return[[xChunk(v,!quoted,!quoted,quoted)]]; } var special=null; if(name==='?')special=String(sess.lastCode);
 else if(name==='#')special=String(sess.positional.length);
 else if(name==='$')special=String(sess.pid||2);
 else if(name==='!')special=sess.lastBgPid?String(sess.lastBgPid):'';
 else if(name==='-')special=xFlagsString(sess,io);
 else if(name==='_')special=sess._lastArg||sess.vars._||''; if(special!=null){
  return[[xChunk(special,!quoted,!quoted,quoted)]]; } if(subscript==='@'||subscript==='*'){
  var a=xGetArray(sess,xResolveName(sess,name),false); var vals=a?xArrayValues(a):[];
  return xValueFields(vals,sess,quoted,subscript==='*'); } if(subscript!=null){
  var elem=await xArrayElem(sess,name,subscript,io); if(elem==null){ if(sess.setOpts.u){
    throw new xError(xErrPrefix(sess)+name+'['+subscript+']: unbound variable',1,true); } elem=''; }
  return[[xChunk(elem,!quoted,!quoted,quoted)]]; } var val=xGetVar(sess,name,io); if(val==null){
  if(sess.setOpts.u){ throw new xError(xErrPrefix(sess)+name+': unbound variable',1,true); } val=''; }
 return[[xChunk(val,!quoted,!quoted,quoted)]]; } async function xArrayElem(sess,name,subscript,io){
 var a=xGetArray(sess,xResolveName(sess,name),false); if(!a){
  if(String(subscript).trim()==='0')return xGetVar(sess,name,io); return undefined; } var key; if(a.assoc){
  key=await xExpandSingle(String(subscript),sess,io,{}); } else {
  var idx=await xArith(String(subscript),sess,io); if(idx<0){ var keys=xArrayKeys(a); key=keys[keys.length+idx];
   if(key==null)return undefined; } else key=String(idx); } return a.map[key]; }
function xFindTopLevel(s,ch,start){ var depth=0,bdepth=0; for(var i=start||0;i<s.length;i++){ var c=s[i];
  if(c==="'"||c==='"'){ var e=xScanQuote(s,i); if(e<0)return-1; i=e-1;continue; } if(c==='\\'){i++;continue;}
  if(c==='$'&&(s[i+1]==='('||s[i+1]==='{')){ var eg=s[i+1]==='('?xScanParenGroup(s,i+1)
                :xScanBraceGroup(s,i+1); if(eg<0)return-1; i=eg-1;continue; } if(c==='{')depth++;
  else if(c==='}')depth--;
  else if(c==='[')bdepth++;
  else if(c===']')bdepth--;
  else if(c===ch&&depth===0&&bdepth===0)return i; } return-1; }
async function xExpandParam(inner,sess,io,quoted){ var orig=inner; function badSub(){
  throw new xError(xErrPrefix(sess)+'${'+orig+'}: bad substitution',1,true); } if(inner==='')badSub();
 var lengthMode=false; if(inner[0]==='#'&&inner.length>1&&
   /^[A-Za-z_@*#?$!_-]/.test(inner[1])){ var restAfterHash=inner.slice(1);
  if(/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?$/.test(restAfterHash)||
    /^[@*#?$!_-]$/.test(restAfterHash)){ lengthMode=true; inner=restAfterHash; } }
 if(inner[0]==='!'&&inner.length>1){ var irest=inner.slice(1);
  var im=irest.match(/^([A-Za-z_][A-Za-z0-9_]*)(\[([@*])\])?$/); if(im&&im[2]){
   var arr=xGetArray(sess,xResolveName(sess,im[1]),false); var keys=arr?xArrayKeys(arr):[];
   return xValueFields(keys,sess,quoted,im[3]==='*'); } var pm=irest.match(/^([A-Za-z_][A-Za-z0-9_]*)([@*])$/);
  if(pm){ var names=Object.keys(sess.vars).filter(function(k){ return k.indexOf(pm[1])===0; }).sort();
   return xValueFields(names,sess,quoted,pm[2]==='*'); } if(/^[A-Za-z_][A-Za-z0-9_]*$/.test(irest)){
   var target=xGetVar(sess,irest,io); if(target==null||target===''){
    throw new xError(xErrPrefix(sess)+irest+': invalid indirect expansion',1,false); }
   var tm=String(target).match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\[([^\]]*)\])?$/); if(!tm){
    throw new xError(xErrPrefix(sess)+target+': invalid indirect expansion',1,false); }
   return xParamValueFields(tm[1],tm[2]==null?null:tm[2],sess,io,quoted); } }
 var name=null,subscript=null,pos=0; var nm=inner.match(/^[A-Za-z_][A-Za-z0-9_]*/);
 if(nm){name=nm[0];pos=name.length;}
 else if(/^[0-9]+/.test(inner)){ name=inner.match(/^[0-9]+/)[0];pos=name.length;
 } else if(/^[@*#?$!_-]/.test(inner)){ name=inner[0];pos=1; } else badSub(); if(inner[pos]==='['){
  var depth=0,j=pos,close=-1; while(j<inner.length){ var cj=inner[j]; if(cj==="'"||cj==='"'){
    var e=xScanQuote(inner,j); if(e<0)badSub(); j=e;continue; } if(cj==='[')depth++;
   else if(cj===']'){depth--;if(!depth){close=j;break;}} j++; } if(close<0)badSub();
  subscript=inner.slice(pos+1,close); pos=close+1; } var rest=inner.slice(pos); if(lengthMode){ var len;
  if(name==='@'||name==='*')len=sess.positional.length;
  else if(subscript==='@'||subscript==='*'){ var la=xGetArray(sess,xResolveName(sess,name),false);
   len=la?xArrayKeys(la).length:0; } else if(subscript!=null){ var el=await xArrayElem(sess,name,subscript,io);
   len=el==null?0:String(el).length; } else if(/^[@*#?$!_-]$/.test(name)){
   var sp=await xParamValueFields(name,null,sess,io,true); len=sp[0][0].t.length; } else {
   var lv=xGetVar(sess,name,io); if(lv==null&&sess.setOpts.u){
    throw new xError(xErrPrefix(sess)+name+': unbound variable',1,true); } len=lv==null?0:String(lv).length; }
  return[[xChunk(String(len),!quoted,!quoted,quoted)]]; }
 if(!rest)return xParamValueFields(name,subscript,sess,io,quoted);
 var isMulti=subscript==='@'||subscript==='*'||
  ((name==='@'||name==='*')&&subscript==null); var values,isSet; if(name==='@'||name==='*'){
  values=sess.positional.slice(); isSet=values.length>0; } else if(subscript==='@'||subscript==='*'){
  var a2=xGetArray(sess,xResolveName(sess,name),false); values=a2?xArrayValues(a2):[];
  isSet=!!a2&&values.length>0; } else if(subscript!=null){ var ev=await xArrayElem(sess,name,subscript,io);
  values=[ev==null?'':String(ev)]; isSet=ev!=null; } else if(/^[0-9]+$/.test(name)){ var pidx=parseInt(name,10);
  var pv=pidx===0?sess.zero:sess.positional[pidx-1]; values=[pv==null?'':pv]; isSet=pv!=null; } else {
  var sv=xGetVar(sess,name,io); values=[sv==null?'':String(sv)]; isSet=sv!=null||xVarIsSet(sess,name); }
 var scalar=isMulti?values.join(' '):values[0]; var isNull=!isSet||scalar==='';
 function resultFields(vals,star){ if(isMulti){ var joinStar=subscript==='*'||name==='*';
   return xValueFields(vals,sess,quoted,star==null?joinStar:star); }
  return[[xChunk(vals[0]==null?'':vals[0],!quoted,!quoted,quoted)]]; } var op2=rest.substr(0,2);
 var defOps=[':-',':=',':?',':+','-','=','?','+']; var matchedOp=null; for(var oi=0;oi<defOps.length;oi++){
  if(rest.indexOf(defOps[oi])===0){matchedOp=defOps[oi];break;} } if(matchedOp){
  var wordRaw=rest.slice(matchedOp.length); var colon=matchedOp[0]===':'; var kind=colon?matchedOp[1]:matchedOp;
  var useAlt=colon?!isNull:isSet; if(kind==='-'){ if(useAlt)return resultFields(values);
   var dv=await xExpandSingle(wordRaw,sess,io,{tilde:true}); return[[xChunk(dv,!quoted,!quoted,quoted)]]; }
  if(kind==='+'){ if(!useAlt)return[[xChunk('',!quoted,!quoted,quoted)]];
   var av=await xExpandSingle(wordRaw,sess,io,{tilde:true}); return[[xChunk(av,!quoted,!quoted,quoted)]]; }
  if(kind==='='){ if(useAlt)return resultFields(values);
   var nv=await xExpandSingle(wordRaw,sess,io,{tilde:true}); if(/^[0-9@*#?$!_-]$/.test(name))badSub();
   if(subscript!=null&&subscript!=='@'&&subscript!=='*'){ await xSetArrayElem(sess,name,subscript,nv,io);
   } else { xSetVar(sess,name,nv,io); } return[[xChunk(nv,!quoted,!quoted,quoted)]]; } if(kind==='?'){
   if(useAlt)return resultFields(values); var msg=wordRaw
    ?await xExpandSingle(wordRaw,sess,io,{tilde:true})
    :'parameter null or not set'; throw new xError(xErrPrefix(sess)+name+': '+msg,1,true); } }
 if(rest[0]===':'){ var spec=rest.slice(1); var colonAt=xFindTopLevel(spec,':',0);
  var offRaw=colonAt<0?spec:spec.slice(0,colonAt); var lenRaw=colonAt<0?null:spec.slice(colonAt+1);
  var off=offRaw.trim()===''?0:await xArith(offRaw,sess,io); var len2=lenRaw==null||lenRaw.trim()===''?null
   :await xArith(lenRaw,sess,io); if(isMulti){ var start=off<0?Math.max(0,values.length+off):off;
   var sliced=len2==null?values.slice(start)
    :len2<0?values.slice(start,values.length+len2)
    :values.slice(start,start+len2); return resultFields(sliced); } var str=values[0];
  var sstart=off<0?Math.max(0,str.length+off):off; var sub=len2==null?str.slice(sstart)
   :len2<0?str.slice(sstart,str.length+len2)
   :str.slice(sstart,sstart+len2); return[[xChunk(sub,!quoted,!quoted,quoted)]]; }
 if(rest[0]==='#'||rest[0]==='%'){ var longest=rest[1]===rest[0]; var patRaw=rest.slice(longest?2:1);
  var pat=await xExpandPattern(patRaw,sess,io); var re=xPatternRe(pat,sess);
  var trimmed=values.map(function(val){ var best=null; for(var k=0;k<=val.length;k++){
    var piece=rest[0]==='#'?val.slice(0,k):val.slice(val.length-k); if(re.test(piece)){ best=k;
     if(!longest)break; } } if(best==null)return val;
   return rest[0]==='#'?val.slice(best):val.slice(0,val.length-best); }); return resultFields(trimmed); }
 if(rest[0]==='/'){ var global=false,anchor=null,idx=1; if(rest[1]==='/'){global=true;idx=2;}
  else if(rest[1]==='#'){anchor='start';idx=2;}
  else if(rest[1]==='%'){anchor='end';idx=2;} var body=rest.slice(idx); var slashAt=xFindTopLevel(body,'/',0);
  var patRaw2=slashAt<0?body:body.slice(0,slashAt); var repRaw=slashAt<0?'':body.slice(slashAt+1);
  var pat2=await xExpandPattern(patRaw2,sess,io); var re2=xPatternRe(pat2,sess); var replaced=[];
  for(var vi=0;vi<values.length;vi++){ replaced.push(await xPatternReplace(values[vi],re2,repRaw,
    global,anchor,sess,io)); } return resultFields(replaced); }
 if(rest.substr(0,2)==='^^'||rest.substr(0,2)===',,'||
   rest[0]==='^'||rest[0]===','){ var all=rest[1]===rest[0]; var up=rest[0]==='^';
  var cpatRaw=rest.slice(all?2:1); var cpat=cpatRaw?await xExpandPattern(cpatRaw,sess,io):null;
  var cre=cpat?xPatternRe(cpat,sess):null; var cased=values.map(function(val){ var out='';
   for(var ci=0;ci<val.length;ci++){ var ch=val[ci]; if((all||ci===0)&&(!cre||cre.test(ch))){
     ch=up?ch.toUpperCase():ch.toLowerCase(); } out+=ch; } return out; }); return resultFields(cased); }
 if(rest[0]==='@'&&rest.length===2){ var mode=rest[1]; var transformed=values.map(function(val){ switch(mode){
    case 'Q':return xQuote(val); case 'U':return val.toUpperCase(); case 'L':return val.toLowerCase();
    case 'u':return val.charAt(0).toUpperCase()+val.slice(1); case 'E':return xAnsiC(val);
    case 'P':return xExpandPrompt(val,sess,io); case 'a':{ var attrs='';
     if(xGetArray(sess,name,false))attrs+=xGetArray(sess,name,false).assoc?'A':'a';
     if(sess.exported[name])attrs+='x'; if(sess.readonlyVars[name])attrs+='r'; if(sess.intVars[name])attrs+='i';
     return attrs; } default:return val; } }); return resultFields(transformed); } badSub(); }
async function xPatternReplace(val,re,repRaw,global,anchor,sess,io){ async function replacement(match){
  var parts=[],cur=''; for(var i=0;i<repRaw.length;i++){ var c=repRaw[i]; if(c==="'"||c==='"'){
    var e=xScanQuote(repRaw,i); if(e>0){cur+=repRaw.slice(i,e);i=e-1;continue;} }
   if(c==='\\'&&repRaw[i+1]==='&'){cur+='\\&';i++;continue;} if(c==='&'){parts.push(cur);cur='';continue;}
   cur+=c; } parts.push(cur); var expanded=[]; for(var pi=0;pi<parts.length;pi++){
   expanded.push(await xExpandSingle(parts[pi],sess,io,{})); } return expanded.join(match); }
 var out='',pos=0,replacedAny=false; while(pos<=val.length){ var found=null;
  var startFrom=anchor==='start'?0:pos; var startTo=anchor==='end'?val.length:val.length;
  for(var s=startFrom;s<=startTo&&!found;s++){ if(anchor==='start'&&s>0)break; var bestEnd=-1;
   for(var e2=s;e2<=val.length;e2++){ if(anchor==='end'&&e2!==val.length)continue;
    if(re.test(val.slice(s,e2)))bestEnd=e2; } if(bestEnd>=0)found={s:s,e:bestEnd}; }
  if(!found){out+=val.slice(pos);break;} out+=val.slice(pos,found.s);
  out+=await replacement(val.slice(found.s,found.e)); replacedAny=true;
  if(!global||anchor){out+=val.slice(found.e);break;} if(found.e===found.s){
   if(found.e<val.length){out+=val[found.e];pos=found.e+1;}
   else break; } else pos=found.e; } return out; } async function xSetArrayElem(sess,name,subscript,value,io){
 if(sess.readonlyVars[name]){ throw new xError(xErrPrefix(sess)+name+': readonly variable',1,false); }
 var a=xGetArray(sess,xResolveName(sess,name),true); var key;
 if(a.assoc)key=await xExpandSingle(String(subscript),sess,io,{});
 else { var idx=await xArith(String(subscript),sess,io); if(idx<0){ var keys=xArrayKeys(a);
   key=keys[keys.length+idx]; if(key==null){
    throw new xError(xErrPrefix(sess)+name+': bad array subscript',1,false); } } else key=String(idx); }
 a.map[key]=String(value); return value; } async function xExpandSingle(raw,sess,io,opts){ opts=opts||{};
 var fields=await xExpandChunks(raw,sess,io, {tilde:opts.tilde,tildeColon:opts.tildeColon});
 return fields.map(function(f){ return f.map(function(ch){return ch.t;}).join(''); }).join(' '); }
async function xExpandPattern(raw,sess,io){ var fields=await xExpandChunks(raw,sess,io,{tilde:true});
 return fields.map(function(f){ return f.map(function(ch){ return ch.glob?ch.t:xLitEncode(ch.t); }).join('');
 }).join(' '); } async function xExpandRegexPart(raw,sess,io){
 var fields=await xExpandChunks(raw,sess,io,{tilde:false}); return fields.map(function(f){
  return f.map(function(ch){ return ch.glob?ch.t:escRe(ch.t); }).join(''); }).join(' '); }
function xSplitFields(fields,sess){ var ifs=sess.vars.IFS==null?' \t\n':sess.vars.IFS; if(ifs===''){
  return fields.filter(function(f){ return f.some(function(ch){return ch.t!==''||ch.keep;}); }); } var out=[];
 fields.forEach(function(field){ var items=[]; field.forEach(function(ch){ if(ch.split&&ch.t){
    for(var i=0;i<ch.t.length;i++){ items.push({t:ch.t[i],glob:ch.glob,maybeDelim:true}); }
   } else if(ch.t||ch.keep){ items.push({t:ch.t,glob:ch.glob,maybeDelim:false,keep:ch.keep}); } }); var idx=0;
  function isIfs(item){ return item.maybeDelim&&item.t.length===1&&ifs.indexOf(item.t)>=0; }
  function isIfsWs(item){ return isIfs(item)&&' \t\n'.indexOf(item.t)>=0; } var leadNonWs=0,sawLead=false;
  while(idx<items.length&&isIfs(items[idx])){ sawLead=true; if(!isIfsWs(items[idx]))leadNonWs++; idx++; }
  if(sawLead&&idx<items.length){ for(var e=0;e<leadNonWs;e++)out.push([]); } else if(sawLead&&leadNonWs>1){
   for(var e2=0;e2<leadNonWs-1;e2++)out.push([]); } var cur=null; while(idx<items.length){
   if(isIfs(items[idx])){ var nonWs=0; while(idx<items.length&&isIfs(items[idx])){
     if(!isIfsWs(items[idx]))nonWs++; idx++; } if(cur!=null){out.push(cur);cur=null;}
    var empties=idx<items.length?nonWs-1:nonWs-1; for(var k=0;k<empties;k++)out.push([]); continue; }
   if(cur==null)cur=[]; var item=items[idx++]; var last=cur[cur.length-1];
   if(last&&last.glob===item.glob&&!item.keep)last.t+=item.t;
   else cur.push({t:item.t,glob:item.glob,keep:item.keep,split:false}); } if(cur!=null)out.push(cur); });
 return out; } function xGlobPathname(pat,sess){ var absolute=pat[0]==='/';
 var trailingSlash=pat.length>1&&pat[pat.length-1]==='/'; var body=trailingSlash?pat.slice(0,-1):pat;
 var segs=body.split('/').filter(function(s,i){ return!(i===0&&s===''); }); var results=[];
 var dotglob=sess.shopt.dotglob; var globstar=sess.shopt.globstar; var nocase=sess.shopt.nocaseglob;
 function segRe(seg){ return new RegExp('^(?:'+xGlobToRe(seg)+')$',nocase?'i':''); }
 function walk(dir,idx,display){ if(idx>=segs.length){ var st=vfsStat(dir);
   if(st&&(!trailingSlash||st.type==='dir')){ results.push(display===''?(absolute?'/':'.'):display); } return; }
  var seg=segs[idx]; var last=idx===segs.length-1; if(seg==='**'&&globstar){ walk(dir,idx+1,display);
   var names=vfsList(dir)||[]; names.forEach(function(name){ if(name[0]==='.'&&!dotglob)return;
    var child=(dir==='/'?'':dir)+'/'+name; var cst=vfsStat(child); if(cst&&cst.type==='dir'){
     walk(child,idx,display?display+'/'+name:name); } }); return; } if(!xPatternHasMeta(seg)){
   var literal=seg.split(X_LIT).join(''); var childPath=literal==='.'?dir
    :literal==='..'?parentPath(dir)
    :normPath((dir==='/'?'':dir)+'/'+literal,'/'); var disp=display?display+'/'+literal:literal;
   if(absolute&&idx===0)disp='/'+literal; if(last){ var st2=vfsStat(childPath);
    if(st2&&(!trailingSlash||st2.type==='dir'))results.push(disp); } else { var st3=vfsStat(childPath);
    if(st3&&st3.type==='dir')walk(childPath,idx+1,disp); } return; } var re=segRe(seg);
  var names2=vfsList(dir)||[]; names2.forEach(function(name){ if(name[0]==='.'&&seg[0]!=='.'&&!dotglob)return;
   if(!re.test(name))return; var child=(dir==='/'?'':dir)+'/'+name; var disp=display?display+'/'+name:name;
   if(absolute&&idx===0)disp='/'+name; if(last){ var st4=vfsStat(child);
    if(st4&&(!trailingSlash||st4.type==='dir')){ results.push(disp+(trailingSlash?'/':'')); } } else {
    var st5=vfsStat(child); if(st5&&st5.type==='dir')walk(child,idx+1,disp); } }); }
 walk(absolute?'/':sess.cwd,0,absolute?'':''); results.sort(); return results; }
async function xExpandWordFields(raw,sess,io,opts){ opts=opts||{};
 var raws=opts.brace===false?[raw]:xBraceExpand(raw,sess); var allFields=[]; for(var ri=0;ri<raws.length;ri++){
  var fields=await xExpandChunks(raws[ri],sess,io, {tilde:opts.tilde!==false});
  fields.forEach(function(f){allFields.push(f);}); } var split=opts.split===false?allFields.filter(function(f){
  return f.some(function(ch){return ch.t!==''||ch.keep;})||
   allFields.length===1; }):xSplitFields(allFields,sess); var out=[]; for(var fi=0;fi<split.length;fi++){
  var field=split[fi]; var text=field.map(function(ch){return ch.t;}).join(''); var pat=field.map(function(ch){
   return ch.glob?ch.t:xLitEncode(ch.t); }).join('');
  if(opts.glob!==false&&!sess.setOpts.noglob&&xPatternHasMeta(pat)){ var matches=xGlobPathname(pat,sess);
   if(matches.length){ matches.forEach(function(m){out.push(m);}); continue; } if(sess.shopt.failglob){
    throw new xError(xErrPrefix(sess)+'no match: '+text,1,true); } if(sess.shopt.nullglob)continue; }
  out.push(text); } return out; } async function xCommandSub(src,sess,io){ var child=xCloneSess(sess);
 child.loopDepth=0;child.funcDepth=sess.funcDepth; if(!sess.shopt.inherit_errexit)child.setOpts.e=false;
 child.traps={}; var captured=''; var cio=xDeriveIo(io,sess); cio.tty=false;
 cio.write=function(s){captured+=s;}; if(cio._fds)cio._fds[1]={kind:'fn',fn:cio.write}; var code=0; try {
  var list=xParse(src); code=await xExecList(list,child,cio,{noErrExit:false}); } catch(e){
  if(e instanceof FlowSignal&&e.type==='exit')code=e.code;
  else if(e&&e.isShxSyntax){ io.writeErr(xErrPrefix(sess)+e.message+'\n'); code=2; } else if(e&&e.isShxError){
   if(!e.printed)io.writeErr(e.message+'\n'); code=e.code; } else throw e; } if(child.traps.EXIT){
  var trapCmd=child.traps.EXIT; delete child.traps.EXIT; var tio=xDeriveIo(cio,child);
  tio.write=function(s){captured+=s;}; try {await xRunShellInner(trapCmd,child,tio);}
  catch(e2){} } sess._lastCmdSubCode=code; sess._randState=child._randState; return captured.replace(/\n+$/,'');
} var xProcCounter=0; async function xProcessSub(kind,cmdSrc,sess,io){
 if(!vfsStat('/tmp')){try {vfsMkdir('/tmp','/');} catch(e){}}
 var path='/tmp/.shx-ps-'+(sess.pid||2)+'-'+(++xProcCounter); if(kind==='<'){ var child=xCloneSess(sess);
  child.loopDepth=0; if(!sess.shopt.inherit_errexit)child.setOpts.e=false; var captured='';
  var cio=xDeriveIo(io,sess); cio.tty=false; cio.write=function(s){captured+=s;};
  if(cio._fds)cio._fds[1]={kind:'fn',fn:cio.write}; try { var list=xParse(cmdSrc);
   await xExecList(list,child,cio,{noErrExit:false}); } catch(e){
   if(e&&e.isShxError&&!e.printed)io.writeErr(e.message+'\n');
   else if(e&&e.isShxSyntax)io.writeErr(xErrPrefix(sess)+e.message+'\n');
   else if(!(e instanceof FlowSignal))throw e; } vfsWrite(path,captured,'/');
  if(!sess._procTemps)sess._procTemps=[]; sess._procTemps.push(path); return path; } vfsWrite(path,'','/');
 if(!sess._procOut)sess._procOut=[]; sess._procOut.push({cmd:cmdSrc,path:path,io:io}); return path; }
async function xFlushProcSubs(sess,io){ if(sess._procOut&&sess._procOut.length){ var pending=sess._procOut;
  sess._procOut=[]; for(var i=0;i<pending.length;i++){ var item=pending[i]; var data=vfsRead(item.path,'/');
   var child=xCloneSess(sess); child.loopDepth=0; var cio=xDeriveIo(item.io||io,sess);
   cio._in={data:data==null?'':dec(data),pos:0}; cio.stdin=cio._in.data; try { var list=xParse(item.cmd);
    await xExecList(list,child,cio,{noErrExit:true}); } catch(e){
    if(e&&e.isShxError&&!e.printed)io.writeErr(e.message+'\n');
    else if(!(e instanceof FlowSignal)&&!(e&&e.isShxSyntax))throw e; }
   try {vfsRemove(item.path,'/',false);} catch(e2){} } } if(sess._procTemps&&sess._procTemps.length){
  var temps=sess._procTemps; sess._procTemps=[]; temps.forEach(function(p){
   try {vfsRemove(p,'/',false);} catch(e){} }); } } async function xExpandHeredoc(body,sess,io){
 var out='',i=0,n=body.length; while(i<n){ var c=body[i]; if(c==='\\'&&i+1<n&&'$`\\\n'.indexOf(body[i+1])>=0){
   if(body[i+1]!=='\n')out+=body[i+1]; i+=2;continue; } if(c==='$'||c==='`'){
   var r=await xExpandDollarAt(body,i,sess,io,true); if(r){ out+=r.fields.map(function(f){
     return f.map(function(ch){return ch.t;}).join(''); }).join(' '); i=r.end;continue; } } out+=c;i++; }
 return out; } function xExpandPrompt(ps,sess,io){ var user=sess.vars.USER||'root';
 var host=(sess.vars.HOSTNAME||'mousekernel').split('.')[0]; var cwd=sess.cwd; var home=sess.vars.HOME||'/';
 var w=cwd===home?'~'
  :cwd.indexOf(home+'/')===0&&home!=='/'?'~'+cwd.slice(home.length)
  :cwd; return String(ps)
  .replace(/\\u/g,user)
  .replace(/\\h/g,host)
  .replace(/\\H/g,sess.vars.HOSTNAME||'mousekernel')
  .replace(/\\w/g,w)
  .replace(/\\W/g,cwd==='/'?'/':baseName(cwd))
  .replace(/\\s/g,xShellName(sess))
  .replace(/\\v/g,'5.2')
  .replace(/\\V/g,'5.2.0')
  .replace(/\\\$/g,(sess.uid==null||sess.uid===0)?'#':'$')
  .replace(/\\n/g,'\n')
  .replace(/\\r/g,'\r')
  .replace(/\\t/g,'\t')
  .replace(/\\a/g,'\x07')
  .replace(/\\e/g,'\x1b')
  .replace(/\\\\/g,'\\')
  .replace(/\\\[|\\\]/g,''); }
/* ---------------- assignments ---------------- */
function xParseAssignment(raw){ var m=String(raw).match(/^([A-Za-z_][A-Za-z0-9_]*)/); if(!m)return null;
 var name=m[1],pos=name.length,subscript=null; if(raw[pos]==='['){ var depth=0,j=pos,close=-1;
  while(j<raw.length){ var c=raw[j]; if(c==="'"||c==='"'){ var e=xScanQuote(raw,j); if(e<0)return null;
    j=e;continue; } if(c==='[')depth++;
   else if(c===']'){depth--;if(!depth){close=j;break;}} j++; } if(close<0)return null;
  subscript=raw.slice(pos+1,close); pos=close+1; } var append=false;
 if(raw[pos]==='+'&&raw[pos+1]==='='){append=true;pos+=2;}
 else if(raw[pos]==='=')pos+=1;
 else return null; return{name:name,subscript:subscript,append:append, value:raw.slice(pos),raw:raw}; }
function xArrayLiteralElements(inner){ var elems=[],i=0,n=inner.length; while(i<n){ var c=inner[i];
  if(c===' '||c==='\t'||c==='\n'||c==='\r'){i++;continue;}
  if(c==='#'){ while(i<n&&inner[i]!=='\n')i++;continue;} var end=xScanWord(inner,i); if(end===i){i++;continue;}
  elems.push(inner.slice(i,end)); i=end; } return elems; } function xSaveLocal(sess,name){
 if(!sess.localScopes.length)return; var frame=sess.localScopes[sess.localScopes.length-1];
 if(Object.prototype.hasOwnProperty.call(frame,name))return; var a=xGetArray(sess,name,false); frame[name]={
  hadVar:sess.vars[name]!=null, value:sess.vars[name], array:a?{assoc:a.assoc,map:Object.assign({},a.map)}:null,
  exported:!!sess.exported[name], readonly:!!sess.readonlyVars[name], intVar:!!sess.intVars[name],
  caseVar:sess.caseVars[name]||null, nameref:sess.namerefs[name]||null
 }; } function xRestoreLocals(sess,frame){ Object.keys(frame).forEach(function(name){ var saved=frame[name];
  if(saved.hadVar)sess.vars[name]=saved.value;
  else delete sess.vars[name]; if(saved.array)sess.arrays[name]=saved.array;
  else delete sess.arrays[name]; if(saved.exported)sess.exported[name]=true; else delete sess.exported[name];
  if(saved.readonly)sess.readonlyVars[name]=true; else delete sess.readonlyVars[name];
  if(saved.intVar)sess.intVars[name]=true; else delete sess.intVars[name];
  if(saved.caseVar)sess.caseVars[name]=saved.caseVar; else delete sess.caseVars[name];
  if(saved.nameref)sess.namerefs[name]=saved.nameref; else delete sess.namerefs[name]; }); }
async function xApplyAssignment(assign,sess,io,opts){ opts=opts||{}; var name=assign.name;
 if(opts.local)xSaveLocal(sess,name); if(sess.readonlyVars[name]&&!opts.force){
  throw new xError(xErrPrefix(sess)+name+': readonly variable',1,false); } var value=assign.value;
 var isArrayLit=value.length>=2&&value[0]==='('&&
  value[value.length-1]===')'; if(isArrayLit&&assign.subscript==null){ var inner=value.slice(1,-1);
  var elemRaws=xArrayLiteralElements(inner); var existing=xGetArray(sess,name,false);
  var arr=assign.append&&existing
   ?{assoc:existing.assoc,map:Object.assign({},existing.map)}
   :{assoc:existing?existing.assoc:!!opts.assoc,map:{}}; var nextIdx=0; if(assign.append&&!arr.assoc){
   var keys=xArrayKeys(arr); nextIdx=keys.length?Math.max.apply(null,keys.map(Number))+1:0; }
  for(var ei=0;ei<elemRaws.length;ei++){ var eraw=elemRaws[ei]; var em=eraw.match(/^\[([^\]]*)\]\+?=(.*)$/s);
   if(em&&(eraw[0]==='[')){ var evalue=await xExpandSingle(em[2],sess,io, {tilde:true,tildeColon:true});
    if(arr.assoc){ var akey=await xExpandSingle(em[1],sess,io,{}); arr.map[akey]=evalue; } else {
     var eidx=await xArith(em[1],sess,io); arr.map[String(eidx)]=evalue; nextIdx=eidx+1; } } else {
    var fields=await xExpandWordFields(eraw,sess,io,{}); for(var fi=0;fi<fields.length;fi++){ if(arr.assoc){
      throw new xError(xErrPrefix(sess)+name+': associative array requires subscript',1,false); }
     arr.map[String(nextIdx++)]=fields[fi]; } } } sess.arrays[name]=arr; delete sess.vars[name];
  if(opts.exported||sess.setOpts.allexport)sess.exported[name]=true; return; }
 var expanded=await xExpandAssignValue(value,sess,io); if(sess.intVars[name]||opts.intVar){
  expanded=String(await xArith(expanded,sess,io)); } if(assign.subscript!=null){ if(assign.append){
   var cur=await xArrayElem(sess,name,assign.subscript,io); expanded=(cur==null?'':cur)+expanded; }
  await xSetArrayElem(sess,name,assign.subscript,expanded,io);
  if(opts.exported||sess.setOpts.allexport)sess.exported[name]=true; return; } if(assign.append){
  var existingArr=xGetArray(sess,name,false);
  if(existingArr&&sess.vars[name]==null&&xArrayKeys(existingArr).length){
   var firstKey=existingArr.assoc?xArrayKeys(existingArr)[0]:'0';
   existingArr.map[firstKey]=(existingArr.map[firstKey]||'')+expanded; return; }
  expanded=(xGetVar(sess,name,io)||'')+expanded; } if(!assign.append)delete sess.arrays[name];
 xSetVar(sess,name,expanded,io); if(opts.exported)sess.exported[name]=true; }
async function xExpandAssignValue(value,sess,io){ var src=String(value),out='',i=0,atTildePos=true;
 while(i<src.length){ var c=src[i]; if(atTildePos&&c==='~'){
   var tm=src.slice(i).match(/^~([A-Za-z0-9_+-]*)(?=\/|$|:)/); if(tm){ var home=xTildeHome(sess,tm[1]);
    if(home!=null){out+=home;i+=tm[0].length;atTildePos=false;continue;} } } if(c==="'"||c==='"'){
   var e=xScanQuote(src,i); if(e>0){out+=src.slice(i,e);i=e;atTildePos=false;continue;} }
  if(c==='$'&&(src[i+1]==='('||src[i+1]==='{')){ var eg=src[i+1]==='('?xScanParenGroup(src,i+1)
                 :xScanBraceGroup(src,i+1); if(eg>0){out+=src.slice(i,eg);i=eg;atTildePos=false;continue;} }
  out+=c; atTildePos=c===':'; i++; } return xExpandSingle(out,sess,io,{tilde:false}); }
/* ---------------- io and redirection ---------------- */
function xNormalizeIo(io,sess){ io=io||{}; if(io._shxNormalized)return io; var out={ tty:!!io.tty,
  readLine:io.readLine||null, readKey:io.readKey||null, _shxNormalized:true, _writeError:false,
  _piped:!!io._piped
 }; var stdinData=io.stdin==null?'':String(io.stdin); if(io._in)out._in=io._in;
 else if(sess.stdinQueue&&sess._stdinSrc===stdinData&&stdinData!==''){ out._in=sess.stdinQueue; } else {
  out._in={data:stdinData,pos:0}; sess.stdinQueue=out._in; sess._stdinSrc=stdinData; }
 var baseWrite=io.write||function(){}; var baseErr=io.writeErr||io.write||function(){}; out._fds={};
 out._fds[0]={kind:'input',input:out._in}; out._fds[1]={kind:'fn',fn:function(s){baseWrite(s);}};
 out._fds[2]={kind:'fn',fn:function(s){baseErr(s);}}; Object.keys(sess.fds||{}).forEach(function(fd){
  out._fds[fd]=sess.fds[fd]; if(fd==='0'&&sess.fds[fd].input)out._in=sess.fds[fd].input; });
 xAttachIoAccessors(out); return out; } function xAttachIoAccessors(io){ Object.defineProperty(io,'stdin',{
  configurable:true,enumerable:true, get:function(){ return io._in?io._in.data.slice(io._in.pos):''; },
  set:function(v){io._in={data:String(v==null?'':v),pos:0};} });
 io.write=function(s){xFdWrite(io,1,String(s));}; io.writeErr=function(s){xFdWrite(io,2,String(s));};
 io.fdWrite=function(fd,s){return xFdWrite(io,fd,String(s));}; } function xDeriveIo(io,sess){
 var base=xNormalizeIo(io,sess); var out={ tty:base.tty, readLine:base.readLine, readKey:base.readKey,
  _shxNormalized:true, _derived:true, _writeError:false, _piped:base._piped, _in:base._in,
  _fds:Object.assign({},base._fds)
 }; Object.keys(sess.fds||{}).forEach(function(fd){ if(!base._derived||!out._fds[fd]||out._fds[fd]._persistent){
   out._fds[fd]=sess.fds[fd]; if(fd==='0'&&sess.fds[fd].input&&!base._derived){ out._in=sess.fds[fd].input; } }
 }); xAttachIoAccessors(out); return out; } function xFdWrite(io,fd,s){ var sink=io._fds?io._fds[fd]:null;
 if(!sink||sink.kind==='closed'){ io._writeError=true; return false; }
 if(sink.kind==='fn'){sink.fn(s);return true;} if(sink.kind==='capture'){sink.buf.text+=s;return true;}
 if(sink.kind==='file'){ if(sink.path==='/dev/null')return true;
  if(sink.path==='/dev/stdout')return xFdWrite(io,1,s); if(sink.path==='/dev/stderr')return xFdWrite(io,2,s);
  var ok=vfsWrite(sink.path,s,'/',true); if(!ok){io._writeError=true;return false;} return true; }
 if(sink.kind==='input'){io._writeError=true;return false;} return false; } function xCanAccess(sess,st,need){
 if(!st)return false; var uid=sess.uid==null?0:sess.uid; if(uid===0){
  if(need==='x'&&st.type==='file')return(st.mode&0o111)!==0; return true; } var bits;
 if(st.uid===uid)bits=(st.mode>>6)&7;
 else if(st.gid!=null&&
   ((sess.gids||[sess.gid==null?0:sess.gid]).indexOf(st.gid)>=0)){ bits=(st.mode>>3)&7; } else bits=st.mode&7;
 if(need==='r')return(bits&4)!==0; if(need==='w')return(bits&2)!==0; return(bits&1)!==0; }
async function xApplyRedirects(redirects,sess,io){ var out=xDeriveIo(io,sess);
 for(var ri=0;ri<redirects.length;ri++){ var r=redirects[ri]; var fd=r.fd; if(r.fdVar){ fd=10;
   while(out._fds[fd]&&out._fds[fd].kind!=='closed')fd++; sess.vars[r.fdVar]=String(fd); } var op=r.op;
  if(op==='<<'||op==='<<-'){ var body=r.heredoc?r.heredoc.body:''; if(r.heredoc&&!r.heredoc.quoted){
    body=await xExpandHeredoc(body,sess,io); } var hfd=fd==null?0:fd; var hin={data:body,pos:0};
   out._fds[hfd]={kind:'input',input:hin}; if(hfd===0)out._in=hin; continue; } var fields; try {
   fields=await xExpandWordFields(r.target,sess,io,{}); } catch(e){
   if(e&&e.isShxError)return{error:e.message,code:e.code}; throw e; } if(op==='<<<'){ var sfd=fd==null?0:fd;
   var text=await xExpandSingle(r.target,sess,io,{tilde:true}); var sin={data:text+'\n',pos:0};
   out._fds[sfd]={kind:'input',input:sin}; if(sfd===0)out._in=sin; continue; }
  if(fields.length!==1||fields[0]===''){ return{error:xErrPrefix(sess)+r.target+': ambiguous redirect',code:1};
  } var target=fields[0]; if(op==='>&'||op==='<&'){ var fromFd=fd==null?(op==='>&'?1:0):fd; if(target==='-'){
    out._fds[fromFd]={kind:'closed'}; if(fromFd===0)out._in={data:'',pos:0}; continue; }
   if(/^[0-9]+$/.test(target)){ var srcSink=out._fds[parseInt(target,10)];
    if(!srcSink||srcSink.kind==='closed'){ return{error:xErrPrefix(sess)+target+': Bad file descriptor',code:1};
    } out._fds[fromFd]=srcSink; if(fromFd===0&&srcSink.input)out._in=srcSink.input; continue; } if(op==='>&'){
    var both=await xOpenOutFile(target,false,false,sess,io); if(both.error)return both; out._fds[1]=both.sink;
    out._fds[2]=both.sink; continue; } return{error:xErrPrefix(sess)+target+': ambiguous redirect',code:1}; }
  if(op==='&>'||op==='&>>'){ var both2=await xOpenOutFile(target,op==='&>>',false,sess,io);
   if(both2.error)return both2; out._fds[1]=both2.sink; out._fds[2]=both2.sink; continue; }
  if(op==='<'||(op==='<>'&&(fd==null||fd===0))){ var ifd=fd==null?0:fd;
   var input=await xOpenInFile(target,sess,io,out); if(input.error)return input;
   out._fds[ifd]={kind:'input',input:input.input}; if(ifd===0)out._in=input.input; continue; }
  if(op==='>'||op==='>>'||op==='>|'||op==='<>'){ var ofd=fd==null?1:fd;
   var opened=await xOpenOutFile(target,op==='>>'||op==='<>', op==='>|',sess,io); if(opened.error)return opened;
   out._fds[ofd]=opened.sink; continue; } return{error:xErrPrefix(sess)+'unsupported redirection '+op,code:1}; }
 return{io:out}; } async function xOpenInFile(target,sess,io,curIo){
 if(target==='/dev/null')return{input:{data:'',pos:0}}; if(target==='/dev/stdin'||target==='/dev/fd/0'){
  return{input:curIo._in}; } var fdMatch=target.match(/^\/dev\/fd\/([0-9]+)$/); if(fdMatch){
  var sink=curIo._fds[parseInt(fdMatch[1],10)]; if(sink&&sink.input)return{input:sink.input};
  return{error:xErrPrefix(sess)+target+': No such file or directory',code:1}; } var p=normPath(target,sess.cwd);
 var st=vfsStat(p); if(!st){ return{error:xErrPrefix(sess)+target+': No such file or directory',code:1}; }
 if(st.type==='dir'){ return{error:xErrPrefix(sess)+target+': Is a directory',code:1}; }
 if(!xCanAccess(sess,st,'r')){ return{error:xErrPrefix(sess)+target+': Permission denied',code:1}; }
 var data=vfsRead(p); return{input:{data:data==null?'':dec(data),pos:0}}; }
async function xOpenOutFile(target,append,clobberOk,sess,io){
 if(target==='/dev/null')return{sink:{kind:'file',path:'/dev/null'}};
 if(target==='/dev/stdout')return{sink:{kind:'file',path:'/dev/stdout'}};
 if(target==='/dev/stderr')return{sink:{kind:'file',path:'/dev/stderr'}}; var p=normPath(target,sess.cwd);
 var st=vfsStat(p); if(st&&st.type==='dir'){ return{error:xErrPrefix(sess)+target+': Is a directory',code:1}; }
 if(st&&sess.setOpts.noclobber&&!append&&!clobberOk){
  return{error:xErrPrefix(sess)+target+': cannot overwrite existing file',code:1}; }
 if(st&&!xCanAccess(sess,st,'w')){ return{error:xErrPrefix(sess)+target+': Permission denied',code:1}; }
 if(!st){ var parent=vfsStat(parentPath(p)); if(!parent||parent.type!=='dir'){
   return{error:xErrPrefix(sess)+target+': No such file or directory',code:1}; }
  if(!xCanAccess(sess,parent,'w')){ return{error:xErrPrefix(sess)+target+': Permission denied',code:1}; } }
 if(!append){ if(!vfsWrite(p,'','/')){ return{error:xErrPrefix(sess)+target+': cannot create file',code:1}; }
  if(!st&&vfs&&typeof vfs.get==='function'){ var nodeObj=vfs.get(p); if(nodeObj)nodeObj.mode=0o666&~sess.umask;
  } } else if(!st){ if(!vfsWrite(p,'','/')){
   return{error:xErrPrefix(sess)+target+': cannot create file',code:1}; } if(vfs&&typeof vfs.get==='function'){
   var nodeObj2=vfs.get(p); if(nodeObj2)nodeObj2.mode=0o666&~sess.umask; } } return{sink:{kind:'file',path:p}};
}
/* ---------------- test / [ and [[ ]] ---------------- */
function xFileTest(op,path,sess){ var st=vfsStat(path,sess.cwd); switch(op){ case '-e':case '-a':return!!st;
  case '-f':return!!st&&st.type==='file'; case '-d':return!!st&&st.type==='dir';
  case '-s':return!!st&&st.size>0; case '-r':return!!st&&xCanAccess(sess,st,'r');
  case '-w':return!!st&&xCanAccess(sess,st,'w'); case '-x':return!!st&&xCanAccess(sess,st,'x');
  case '-L':case '-h':
   return!!st&&(st.rawType==='symlink'||st.type==='symlink'); case '-b':return!!st&&st.rawType==='block';
  case '-c':return!!st&&(st.rawType==='dev'||st.rawType==='char'); case '-p':return!!st&&st.rawType==='fifo';
  case '-S':return!!st&&st.rawType==='socket'; case '-g':return!!st&&(st.mode&0o2000)!==0;
  case '-u':return!!st&&(st.mode&0o4000)!==0; case '-k':return!!st&&(st.mode&0o1000)!==0;
  case '-O':return!!st&&st.uid===(sess.uid==null?0:sess.uid);
  case '-G':return!!st&&st.gid===(sess.gid==null?0:sess.gid);
  case '-N':return!!st&&st.mtime>(sess._startTime||0); case '-t':return false; default:return false; } }
function xTest2(args,sess,io){ var pos=0; function peek(){return args[pos];} function parseOr(){
  var v=parseAnd(); while(peek()==='-o'){pos++;var r=parseAnd();v=v||r;} return v; } function parseAnd(){
  var v=parseNot(); while(peek()==='-a'&&pos+1<args.length&&
     !(pos===0)){ var save=pos; pos++; if(pos>=args.length){pos=save;break;} var r=parseNot(); v=v&&r; }
  return v; } function parseNot(){ if(peek()==='!'){pos++;return!parseNot();} if(peek()==='('){ pos++;
   var v=parseOr(); if(peek()===')')pos++; return v; } return parsePrimary(); } function parsePrimary(){
  var a=args[pos++]; if(a==null)return false; var unary=['-e','-f','-d','-s','-r','-w','-x','-L','-h','-b','-c',
   '-p','-S','-g','-u','-k','-O','-G','-N','-t','-z','-n','-v','-o','-R'];
  if(unary.indexOf(a)>=0&&pos<args.length&&
    !(a==='-a')){ var operand=args[pos++]; if(a==='-z')return operand===''; if(a==='-n')return operand!=='';
   if(a==='-v'){ var vm=operand.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\[([^\]]*)\])?$/); if(!vm)return false;
    if(vm[2]!=null){ var arr=xGetArray(sess,vm[1],false); return!!arr&&arr.map[vm[2]]!=null; }
    return xVarIsSet(sess,vm[1]); } if(a==='-o')return xOptionIsSet(sess,operand);
   if(a==='-R')return!!sess.namerefs[operand]; if(a==='-t')return io&&io.tty&&/^[0-9]+$/.test(operand);
   return xFileTest(a,operand,sess); } var op=peek();
  var binary=['=','==','!=','<','>','-eq','-ne','-lt','-le','-gt','-ge', '-nt','-ot','-ef','=~'];
  if(op!=null&&binary.indexOf(op)>=0&&pos+1<args.length){ pos++; var b=args[pos++]; switch(op){
    case '=':case '==':return a===b; case '!=':return a!==b; case '<':return a<b; case '>':return a>b;
    case '-eq':return xTestInt(a)===xTestInt(b); case '-ne':return xTestInt(a)!==xTestInt(b);
    case '-lt':return xTestInt(a)<xTestInt(b); case '-le':return xTestInt(a)<=xTestInt(b);
    case '-gt':return xTestInt(a)>xTestInt(b); case '-ge':return xTestInt(a)>=xTestInt(b);
    case '-nt':case '-ot':case '-ef':{ var sa=vfsStat(a,sess.cwd),sb=vfsStat(b,sess.cwd); if(op==='-ef'){
      return!!sa&&!!sb&&normPath(a,sess.cwd)===normPath(b,sess.cwd); } if(!sa)return false;
     if(!sb)return op==='-nt'; return op==='-nt'?sa.mtime>sb.mtime:sa.mtime<sb.mtime; } case '=~':{
     try {return new RegExp(b).test(a);} catch(e){return false;} } } } return a!==''; }
 if(!args.length)return false; var result=parseOr(); return result; } function xTestInt(s){
 var v=parseInt(String(s).trim(),10); return isNaN(v)?0:v; } var X_OPTION_NAMES={
 errexit:'e',nounset:'u',xtrace:'x',pipefail:'pipefail',
 noclobber:'noclobber',noglob:'noglob',allexport:'allexport',
 verbose:'verbose',monitor:'monitor',hashall:'hashall', braceexpand:'braceexpand',histexpand:'histexpand',
 emacs:null,vi:null,ignoreeof:null,interactive:null,
 login_shell:null,posix:null,privileged:null,restricted:null,
 noexec:null,nolog:null,onecmd:null,physical:null,keyword:null
}; function xOptionIsSet(sess,name){ var key=X_OPTION_NAMES[name]; if(key==null)return false;
 if(key==='histexpand')return!!sess.histExpand; return!!sess.setOpts[key]; } function xSetOption(sess,name,on){
 var key=X_OPTION_NAMES[name]; if(key==null){
  if(Object.prototype.hasOwnProperty.call(X_OPTION_NAMES,name))return true; return false; }
 if(key==='histexpand'){sess.histExpand=on;return true;} sess.setOpts[key]=on; return true; }
function xLexTest2(inner){ var toks=[],i=0,n=inner.length; while(i<n){ var c=inner[i];
  if(c===' '||c==='\t'||c==='\n'||c==='\r'){i++;continue;}
  if(inner.substr(i,2)==='&&'||inner.substr(i,2)==='||'||
    inner.substr(i,2)==='=='||inner.substr(i,2)==='!='||
    inner.substr(i,2)==='=~'||inner.substr(i,2)==='<='||
    inner.substr(i,2)==='>='){ toks.push({t:'op',v:inner.substr(i,2)});i+=2;continue; }
  if(c==='('||c===')'||c==='!'||c==='<'||c==='>'||
    c==='='){ toks.push({t:'op',v:c});i++;continue; } var start=i; while(i<n){ var ch=inner[i];
   if(ch===' '||ch==='\t'||ch==='\n'||ch==='\r')break;
   if(inner.substr(i,2)==='&&'||inner.substr(i,2)==='||')break; if(ch==="'"||ch==='"'){
    var e=xScanQuote(inner,i); if(e<0)throw new xSyntax('unexpected EOF in [[ ]]',true); i=e;continue; }
   if(ch==='`'){ var eb=xScanBacktick(inner,i); if(eb<0)throw new xSyntax('unexpected EOF in [[ ]]',true);
    i=eb;continue; } if(ch==='\\'){i+=2;continue;} if(ch==='$'&&(inner[i+1]==='('||inner[i+1]==='{')){
    var eg=inner[i+1]==='('?xScanParenGroup(inner,i+1)
                   :xScanBraceGroup(inner,i+1); if(eg<0)throw new xSyntax('unexpected EOF in [[ ]]',true);
    i=eg;continue; } if((ch==='@'||ch==='*'||ch==='+'||ch==='?'||
     (ch==='!'&&i>start))&&inner[i+1]==='('){ var ex=xScanParenGroup(inner,i+1);
    if(ex<0)throw new xSyntax('unexpected EOF in [[ ]]',true); i=ex;continue; } if(ch==='('||ch===')'){
    i++;continue; } if(ch==='<'||ch==='>'||ch==='='){ if(i===start)break; var two=inner.substr(i,2);
    if(two==='=='||two==='!='||two==='=~'||
      two==='<='||two==='>=')break; if(ch==='<'||ch==='>')break; i++;continue; } i++; } if(i===start){
   toks.push({t:'op',v:inner[i]});i++;continue; } toks.push({t:'word',raw:inner.slice(start,i)}); }
 toks.push({t:'eof',v:''}); return toks; } async function xExecTest2(raw,sess,io){ var toks=xLexTest2(raw);
 var pos=0; function peek(){return toks[pos];} function isOp(v){var t=peek();return t.t==='op'&&t.v===v;}
 async function parseOr(){ var v=await parseAnd(); while(isOp('||')){pos++;var r=await parseAnd();v=v||r;}
  return v; } async function parseAnd(){ var v=await parseNot();
  while(isOp('&&')){pos++;var r=await parseNot();v=v&&r;} return v; } async function parseNot(){ if(isOp('!')){
   pos++; return!(await parseNot()); } if(isOp('(')){ pos++; var v=await parseOr(); if(isOp(')'))pos++;
   else throw new xSyntax('syntax error in [[ ]]',false); return v; } return parsePrimary(); }
 async function expandOperand(rawWord){ return xExpandSingle(rawWord,sess,io,{tilde:true}); }
 async function parsePrimary(){ var t=peek(); if(t.t==='eof')throw new xSyntax('syntax error in [[ ]]',true);
  if(t.t==='op'&&t.v==='!'){ var patRaw='!'; pos++; if(isOp('(')){ return!(await parseNot()); } return true; }
  if(t.t!=='word'){ throw new xSyntax('syntax error near unexpected token `'+t.v+'\'',false,t.v); }
  var firstRaw=t.raw; var unary=['-e','-f','-d','-s','-r','-w','-x','-L','-h','-b','-c',
   '-p','-S','-g','-u','-k','-O','-G','-N','-t','-z','-n','-v','-o','-R','-a']; var nextTok=toks[pos+1];
  if(unary.indexOf(firstRaw)>=0&&nextTok&&nextTok.t==='word'){ pos+=2;
   var operand=await expandOperand(nextTok.raw); if(firstRaw==='-z')return operand==='';
   if(firstRaw==='-n')return operand!==''; if(firstRaw==='-v'){
    var vm=operand.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\[([^\]]*)\])?$/); if(!vm)return false; if(vm[2]!=null){
     var arr=xGetArray(sess,vm[1],false); if(vm[2]==='@'||vm[2]==='*')return!!arr;
     return!!arr&&arr.map[vm[2]]!=null; } return xVarIsSet(sess,vm[1]); }
   if(firstRaw==='-o')return xOptionIsSet(sess,operand); if(firstRaw==='-R')return!!sess.namerefs[operand];
   if(firstRaw==='-t')return!!io.tty; return xFileTest(firstRaw,operand,sess); } pos++;
  var left=await expandOperand(firstRaw); var opTok=peek(); var binaryOps=['=','==','!=','=~','<','>'];
  var binaryWords=['-eq','-ne','-lt','-le','-gt','-ge','-nt','-ot','-ef']; var op=null;
  if(opTok.t==='op'&&binaryOps.indexOf(opTok.v)>=0)op=opTok.v;
  else if(opTok.t==='word'&&binaryWords.indexOf(opTok.raw)>=0)op=opTok.raw; if(!op)return left!==''; pos++;
  var rightTok=peek(); if(rightTok.t==='op'&&rightTok.v==='!'){ var reconstructed='!'; pos++; if(isOp('(')){
    var depth=0,buf='('; pos++; depth=1; while(peek().t!=='eof'&&depth>0){ var tk=toks[pos++];
     if(tk.t==='op'&&tk.v==='(')depth++; if(tk.t==='op'&&tk.v===')')depth--; buf+=tk.t==='word'?tk.raw:tk.v;
     if(depth>0&&peek().t==='word')buf+=' '; } reconstructed+=buf; }
   var negPat=await xExpandPattern(reconstructed,sess,io); var negHit=xPatternMatch(negPat,left,sess);
   return op==='!='?!negHit:negHit; } if(rightTok.t!=='word'){ throw new xSyntax('syntax error in [[ ]]',false);
  } pos++; if(op==='='||op==='=='||op==='!='){ var pat=await xExpandPattern(rightTok.raw,sess,io);
   var hit=xPatternMatch(pat,left,sess); return op==='!='?!hit:hit; } if(op==='=~'){
   var reSrc=await xExpandRegexPart(rightTok.raw,sess,io); var re; try {re=new RegExp(reSrc);}
   catch(e){ throw new xError(xErrPrefix(sess)+'invalid regular expression: '+reSrc,2,false); }
   var m=re.exec(left); if(m){ sess.arrays.BASH_REMATCH=xMakeArray(
     Array.prototype.map.call(m,function(x){return x==null?'':x;})); return true; }
   sess.arrays.BASH_REMATCH=xMakeArray([]); return false; } var right=await expandOperand(rightTok.raw);
  if(op==='<')return left<right; if(op==='>')return left>right; if(op==='-nt'||op==='-ot'||op==='-ef'){
   return xTest2([left,op,right],sess,io); } var li=await xArith(left===''?'0':left,sess,io);
  var ri=await xArith(right===''?'0':right,sess,io); switch(op){ case '-eq':return li===ri;
   case '-ne':return li!==ri; case '-lt':return li<ri; case '-le':return li<=ri; case '-gt':return li>ri;
   case '-ge':return li>=ri; } return false; } if(peek().t==='eof')return 1; var result=await parseOr();
 return result?0:1; }
/* ---------------- executor ---------------- */
async function xExecList(list,sess,io,ctx){ ctx=ctx||{}; var code=sess.lastCode;
 for(var i=0;i<list.items.length;i++){ var item=list.items[i]; if(item.line)sess.lineno=item.line; if(item.bg){
   code=xStartBackground(item.node,sess,io,ctx); sess.lastCode=code; continue; } try {
   code=await xExecAndOr(item.node,sess,io,ctx); } catch(e){ if(e&&e.isShxError&&e.fatal&&
     (sess._expansionFatal===false||io.tty)){ if(!e.printed)io.writeErr(e.message+'\n'); code=e.code;
   } else throw e; } sess.lastCode=code; if(sess.exited)break; } return code; }
function xStartBackground(node,sess,io,ctx){ var child=xCloneSess(sess);
 child.loopDepth=0;child.funcDepth=0;child.localScopes=[]; var pid=nextPid++; child.pid=pid; sess.lastBgPid=pid;
 var jobId=1; var used={}; sess.jobs.forEach(function(j){used[j.id]=true;}); while(used[jobId])jobId++;
 var cmdText=xNodeText(node); var job={id:jobId,pid:pid,cmd:cmdText,done:false,
  code:null,reported:false,killed:null,sess:child}; job.promise=(async function(){ var code; try {
   code=await xExecAndOr(node,child,io, {noErrExit:true,background:true}); } catch(e){
   if(e instanceof FlowSignal&&e.type==='exit')code=e.code;
   else if(e&&e.isShxError){ if(!e.printed)io.writeErr(e.message+'\n'); code=e.code;
   } else if(e&&e.isShxSyntax){ io.writeErr(xErrPrefix(sess)+e.message+'\n'); code=2; } else code=1; }
  job.done=true; job.code=job.killed!=null?job.killed:code; return job.code; })(); sess.jobs.push(job);
 if(io.tty||sess.setOpts.monitor){ io.writeErr('['+jobId+'] '+pid+'\n'); } return 0; } function xNodeText(node){
 if(!node)return ''; if(node.kind==='andor'){ return node.parts.map(function(part,i){
   return(i?part.op+' ':'')+xNodeText(part.node); }).join(' '); } if(node.kind==='pipeline'){
  return(node.negate?'! ':'')+node.cmds.map(xNodeText).join(' | '); }
 if(node.kind==='simple')return node.words.join(' '); if(node.kind==='arith')return '(('+node.raw+'))';
 if(node.kind==='test2')return '[['+node.raw+']]'; return node.kind; }
async function xExecAndOr(node,sess,io,ctx){ var code=sess.lastCode; for(var i=0;i<node.parts.length;i++){
  var part=node.parts[i]; if(i>0){ if(part.op==='&&'&&code!==0)continue; if(part.op==='||'&&code===0)continue; }
  var isLast=i===node.parts.length-1; var pctx={noErrExit:ctx.noErrExit||!isLast,
   background:ctx.background,aliasChain:ctx.aliasChain}; code=await xExecPipeline(part.node,sess,io,pctx);
  sess.lastCode=code; if(sess.exited)break; } return code; }
async function xMaybeErrExit(sess,io,code,ctx,negate){
 if(code===0||ctx.noErrExit||ctx.background||negate)return; if(sess.traps.ERR&&!sess._inTrap){
  sess._inTrap=true; try {await xRunShellInner(sess.traps.ERR,sess,io);}
  catch(e){if(e instanceof FlowSignal&&e.type==='exit')throw e;}
  finally {sess._inTrap=false;} } if(sess.setOpts.e){ sess.exited=true; throw xExitSignal(code); } }
async function xExecPipeline(node,sess,io,ctx){ var start=Date.now(); var codes=[]; var stdinData=null;
 var single=node.cmds.length===1; for(var i=0;i<node.cmds.length;i++){ var last=i===node.cmds.length-1;
  var cmdSess=sess; if(!single&&!(last&&sess.shopt.lastpipe&&!node.negate)){ cmdSess=xCloneSess(sess);
   cmdSess.loopDepth=0; cmdSess.pid=nextPid++; } var cmdIo=xDeriveIo(io,sess); if(stdinData!=null){
   cmdIo._in={data:stdinData,pos:0}; cmdIo._piped=true;
   if(cmdIo._fds[0])cmdIo._fds[0]={kind:'input',input:cmdIo._in}; } var capture=null; if(!last){
   capture={text:''}; cmdIo._fds[1]={kind:'capture',buf:capture};
   if(node.pipeErr[i+1])cmdIo._fds[2]={kind:'capture',buf:capture}; cmdIo.tty=false; } var code; try {
   code=await xExecCommand(node.cmds[i],cmdSess,cmdIo,ctx); } catch(e){ if(!single&&e&&e.isShxError&&e.fatal){
    if(!e.printed)io.writeErr(e.message+'\n'); code=e.code;
   } else if(!single&&e instanceof FlowSignal&&e.type==='exit'){ code=e.code; } else throw e; }
  codes.push(code); sess.lastCode=code; stdinData=capture?capture.text:null;
  if(cmdSess!==sess)sess._randState=cmdSess._randState; } sess.arrays.PIPESTATUS=xMakeArray(codes.map(String));
 var finalCode=codes[codes.length-1]; if(sess.setOpts.pipefail){ for(var k=codes.length-1;k>=0;k--){
   if(codes[k]!==0){finalCode=codes[k];break;} } } if(node.time){ var secs=(Date.now()-start)/1000;
  io.writeErr('\nreal\t'+secs.toFixed(3)+'s\nuser\t0.000s\nsys\t0.000s\n'); }
 var result=node.negate?(finalCode===0?1:0):finalCode; sess.lastCode=result;
 await xMaybeErrExit(sess,io,result,ctx,node.negate); return result; }
async function xWithRedirects(node,sess,io,fn){ if(!node.redirects||!node.redirects.length)return fn(io);
 var applied=await xApplyRedirects(node.redirects,sess,io);
 if(applied.error){io.writeErr(applied.error+'\n');return applied.code||1;} var code=await fn(applied.io);
 if(applied.io._writeError&&code===0)code=1; return code; } async function xExecCommand(node,sess,io,ctx){
 if(node.line)sess.lineno=node.line; var code; switch(node.kind){ case 'simple':
   code=await xExecSimple(node,sess,io,ctx); break; case 'arith':
   code=await xWithRedirects(node,sess,io,async function(io2){ xTrace(sess,io2,'(('+node.raw.trim()+'))'); try {
     var v=await xArith(node.raw,sess,io2); return v!==0?0:1; } catch(e){ if(e&&e.isShxError){
      if(!e.printed)io2.writeErr(e.message+'\n'); return 1; } throw e; } }); break; case 'test2':
   code=await xWithRedirects(node,sess,io,async function(io2){ xTrace(sess,io2,'[['+node.raw+']]'); try {
     return await xExecTest2(node.raw,sess,io2); } catch(e){ if(e&&e.isShxError){
      if(!e.printed)io2.writeErr(e.message+'\n'); return e.code; } if(e&&e.isShxSyntax){
      io2.writeErr(xErrPrefix(sess)+e.message+'\n'); return 2; } throw e; } }); break; case 'group':
   code=await xWithRedirects(node,sess,io,function(io2){ return xExecList(node.body,sess,io2,ctx); }); break;
  case 'subshell':
   code=await xWithRedirects(node,sess,io,async function(io2){ var child=xCloneSess(sess);
    child.loopDepth=0;child.funcDepth=0;child.localScopes=[]; child.pid=nextPid++;
    child.traps=Object.assign({},sess.traps); delete child.traps.EXIT; var c; try {
     c=await xExecList(node.body,child,io2,ctx); } catch(e){
     if(e instanceof FlowSignal&&e.type==='exit')c=e.code;
     else if(e&&e.isShxError){ if(!e.printed)io2.writeErr(e.message+'\n'); c=e.code; } else throw e; }
    if(child.traps.EXIT){ var trapCmd=child.traps.EXIT; delete child.traps.EXIT;
     try {await xRunShellInner(trapCmd,child,io2);}
     catch(e2){ if(e2 instanceof FlowSignal&&e2.type==='exit')c=e2.code; } } sess._randState=child._randState;
    return c; }); break; case 'funcdef':
   sess.functions[node.name]=node; code=0; break; case 'if':
   code=await xWithRedirects(node,sess,io,async function(io2){ for(var i=0;i<node.branches.length;i++){
     var c=await xExecList(node.branches[i].cond,sess,io2, {noErrExit:true,background:ctx.background});
     sess.lastCode=c; if(c===0)return xExecList(node.branches[i].body,sess,io2,ctx); }
    if(node.elseBody)return xExecList(node.elseBody,sess,io2,ctx); return 0; }); break; case 'for':
   code=await xWithRedirects(node,sess,io,async function(io2){ var items=[];
    if(node.words==null)items=sess.positional.slice();
    else { for(var wi=0;wi<node.words.length;wi++){
      var fields=await xExpandWordFields(node.words[wi],sess,io2,{}); items.push.apply(items,fields); } }
    return xExecLoopBody(sess,io2,ctx,async function(iter){ if(iter>=items.length)return null;
     xSetVar(sess,node.varName,items[iter],io2); return xExecList(node.body,sess,io2,ctx); }); }); break;
  case 'forarith':
   code=await xWithRedirects(node,sess,io,async function(io2){
    if(node.init.trim())await xArith(node.init,sess,io2); var code2=0,guard=0; sess.loopDepth++; try {
     while(guard++<1000000){ if(node.cond.trim()&&await xArith(node.cond,sess,io2)===0)break; try {
       code2=await xExecList(node.body,sess,io2,ctx); } catch(e){ if(e instanceof FlowSignal&&e.type==='break'){
        if((e.levels||1)>1){e.levels--;throw e;} break; }
       if(!(e instanceof FlowSignal&&e.type==='continue'))throw e; if((e.levels||1)>1){e.levels--;throw e;} }
      sess.lastCode=code2; if(node.step.trim())await xArith(node.step,sess,io2); if(sess.exited)break; }
    } finally {sess.loopDepth--;} return code2; }); break; case 'while':
   code=await xWithRedirects(node,sess,io,async function(io2){ var guard=0;
    return xExecLoopBody(sess,io2,ctx,async function(){ if(guard++>1000000)return null;
     var c=await xExecList(node.cond,sess,io2, {noErrExit:true,background:ctx.background}); sess.lastCode=c;
     var go=node.until?c!==0:c===0; if(!go)return null; return xExecList(node.body,sess,io2,ctx); },true); });
   break; case 'case':
   code=await xWithRedirects(node,sess,io,async function(io2){
    var subject=await xExpandSingle(node.word,sess,io2,{tilde:true});
    var fallthrough=false,testNext=true,result=0; for(var ai=0;ai<node.arms.length;ai++){ var arm=node.arms[ai];
     var hit=fallthrough; if(!hit&&testNext){ for(var pi=0;pi<arm.pats.length;pi++){
       var pat=await xExpandPattern(arm.pats[pi],sess,io2); if(xPatternMatch(pat,subject,sess)){hit=true;break;}
      } } fallthrough=false; testNext=true; if(hit){ result=await xExecList(arm.body,sess,io2,ctx);
      sess.lastCode=result; if(arm.term===';&'){fallthrough=true;continue;}
      if(arm.term===';;&'){testNext=true;continue;} break; } } return result; }); break; case 'select':
   code=await xWithRedirects(node,sess,io,async function(io2){ var items=[];
    if(node.words==null)items=sess.positional.slice();
    else { for(var wi=0;wi<node.words.length;wi++){
      var fields=await xExpandWordFields(node.words[wi],sess,io2,{}); items.push.apply(items,fields); } }
    var code2=0,guard=0; sess.loopDepth++; try { while(guard++<10000){ items.forEach(function(item,idx){
       io2.writeErr((idx+1)+') '+item+'\n'); }); var prompt=xExpandPrompt(sess.vars.PS3||'#? ',sess,io2);
      var line=await xReadLine(sess,io2,prompt); if(line==null){io2.writeErr('\n');break;} sess.vars.REPLY=line;
      var num=parseInt(line,10); xSetVar(sess,node.varName, num>=1&&num<=items.length?items[num-1]:'',io2);
      try { code2=await xExecList(node.body,sess,io2,ctx); } catch(e){
       if(e instanceof FlowSignal&&e.type==='break'){ if((e.levels||1)>1){e.levels--;throw e;} break; }
       if(e instanceof FlowSignal&&e.type==='continue'){ if((e.levels||1)>1){e.levels--;throw e;} continue; }
       throw e; } sess.lastCode=code2; if(sess.exited)break; } } finally {sess.loopDepth--;} return code2; });
   break; default:
   code=0; } sess.lastCode=code; return code; } async function xExecLoopBody(sess,io,ctx,iteration,manualStep){
 var code=0,iter=0; sess.loopDepth++; try { while(true){ var result; try { result=await iteration(iter);
   } catch(e){ if(e instanceof FlowSignal&&e.type==='break'){ if((e.levels||1)>1){e.levels--;throw e;} break; }
    if(e instanceof FlowSignal&&e.type==='continue'){ if((e.levels||1)>1){e.levels--;throw e;} iter++; continue;
    } throw e; } if(result==null)break; code=result; sess.lastCode=code; iter++; if(sess.exited)break; }
 } finally {sess.loopDepth--;} return code; } function xTrace(sess,io,text){ if(!sess.setOpts.x)return;
 var ps4=sess.vars.PS4||'+ '; io.writeErr(xExpandPrompt(ps4,sess,io)+text+'\n'); }
async function xReadLine(sess,io,prompt){ if(io.readLine){ var line=await io.readLine(prompt);
  return line==null?null:String(line).replace(/\n$/,''); } var input=io._in;
 if(!input||input.pos>=input.data.length)return null; var nl=input.data.indexOf('\n',input.pos); var text;
 if(nl<0){text=input.data.slice(input.pos);input.pos=input.data.length;}
 else {text=input.data.slice(input.pos,nl);input.pos=nl+1;} return text; }
/* ---------------- simple command dispatch ---------------- */
var X_ASSIGN_BUILTINS=['declare','typeset','local','export', 'readonly'];
var X_SPECIAL_BUILTINS=[':','.','source','break','continue',
 'exec','exit','export','readonly','return','set','shift', 'trap','unset','local','declare','typeset'];
function xArgText(arg){ return typeof arg==='string'?arg:arg.raw; }
async function xExecSimple(node,sess,io,ctx){ var words=node.words;
 if(words.length&&sess.setOpts.expandAliases!==false&&
   sess.shopt.expand_aliases!==false){ var first=words[0]; var chain=ctx.aliasChain||[];
  if(xIsName(first)&&sess.aliases[first]!=null&&
    chain.indexOf(first)<0&&
    !xParseAssignment(first)){ var aliasVal=sess.aliases[first]; var rest=words.slice(1);
   if(/[ \t]$/.test(aliasVal)&&rest.length&&
     sess.aliases[rest[0]]!=null&&chain.indexOf(rest[0])<0){ rest=[sess.aliases[rest[0]]].concat(rest.slice(1));
   } var src=aliasVal+(rest.length?' '+rest.join(' '):''); var list; try {list=xParse(src);}
   catch(e){ if(e&&e.isShxSyntax){ io.writeErr(xErrPrefix(sess)+e.message+'\n'); return 2; } throw e; }
   return xWithRedirects(node,sess,io,function(io2){ return xExecList(list,sess,io2,
     {noErrExit:ctx.noErrExit,background:ctx.background, aliasChain:chain.concat([first])}); }); } }
 var assigns=[],wi=0; while(wi<words.length){ var parsed=xParseAssignment(words[wi]); if(!parsed)break;
  assigns.push(parsed); wi++; } var cmdWords=words.slice(wi); sess._lastCmdSubCode=null;
 var applied=await xApplyRedirects(node.redirects,sess,io); if(applied.error){ io.writeErr(applied.error+'\n');
  return applied.code||1; } var io2=applied.io; try {
  var code=await xDispatchSimple(assigns,cmdWords,node,sess,io2,ctx); if(io2._writeError&&code===0){
   io.writeErr(xErrPrefix(sess)+
    (cmdWords[0]||'sh')+': write error: Bad file descriptor\n'); code=1; } return code; } finally {
  await xFlushProcSubs(sess,io); } } async function xDispatchSimple(assigns,cmdWords,node,sess,io,ctx){
 var argv=[]; var cmdNameRaw=cmdWords.length?cmdWords[0]:null; var literalName=null;
 if(cmdNameRaw&&/^[A-Za-z_][A-Za-z0-9_-]*$/.test(cmdNameRaw)){ literalName=cmdNameRaw; } try {
  for(var i=0;i<cmdWords.length;i++){ var raw=cmdWords[i]; if(i>0&&literalName&&
     X_ASSIGN_BUILTINS.indexOf(literalName)>=0&&
     xParseAssignment(raw)){ argv.push({assign:xParseAssignment(raw),raw:raw}); continue; }
   var fields=await xExpandWordFields(raw,sess,io,{}); fields.forEach(function(f){argv.push(f);}); } } catch(e){
  if(e&&e.isShxError){ if(!e.printed){io.writeErr(e.message+'\n');e.printed=true;} if(e.fatal)throw e;
   return e.code; } throw e; } if(!argv.length){ try { for(var ai=0;ai<assigns.length;ai++){
    await xApplyAssignment(assigns[ai],sess,io,{}); } } catch(e2){ if(e2&&e2.isShxError){
    if(!e2.printed)io.writeErr(e2.message+'\n'); if(e2.fatal)throw e2; return e2.code; } throw e2; }
  if(assigns.length&&sess._lastCmdSubCode!=null){ return sess._lastCmdSubCode; } return 0; }
 var name=xArgText(argv[0]); var args=argv.slice(1); if(sess.setOpts.x){
  var traceParts=assigns.map(function(a){return a.raw;})
   .concat(argv.map(function(a){return xQuote(xArgText(a));})); xTrace(sess,io,traceParts.join(' ')); }
 if(sess.traps.DEBUG&&!sess._inTrap){ sess._inTrap=true; try {await xRunShellInner(sess.traps.DEBUG,sess,io);}
  catch(e3){if(e3 instanceof FlowSignal)throw e3;}
  finally {sess._inTrap=false;} } var persist=X_SPECIAL_BUILTINS.indexOf(name)>=0||
  name==='ev'+'al'; var saved=[]; try { for(var pi=0;pi<assigns.length;pi++){ var an=assigns[pi].name;
   saved.push({name:an,had:sess.vars[an]!=null, value:sess.vars[an], array:xGetArray(sess,an,false)
     ?{assoc:xGetArray(sess,an,false).assoc, map:Object.assign({},xGetArray(sess,an,false).map)} :null,
    exported:!!sess.exported[an]}); await xApplyAssignment(assigns[pi],sess,io,{exported:true}); } } catch(e4){
  if(e4&&e4.isShxError){ if(!e4.printed)io.writeErr(e4.message+'\n'); xRestorePrefix(sess,saved);
   if(e4.fatal)throw e4; return e4.code; } throw e4; } var code; try {
  code=await xRunCommand(name,args,sess,io,ctx,node); } finally { if(!persist)xRestorePrefix(sess,saved); }
 if(args.length)sess._lastArg=xArgText(args[args.length-1]);
 else sess._lastArg=name; sess.vars._=sess._lastArg; return code; } function xRestorePrefix(sess,saved){
 saved.slice().reverse().forEach(function(s){ if(s.had)sess.vars[s.name]=s.value; else delete sess.vars[s.name];
  if(s.array)sess.arrays[s.name]=s.array; else delete sess.arrays[s.name];
  if(s.exported)sess.exported[s.name]=true; else delete sess.exported[s.name]; }); }
async function xRunCommand(name,args,sess,io,ctx,node){ if(sess.functions[name]&&!ctx.bypassFunctions){
  return xCallFunction(name,args.map(xArgText),sess,io,ctx); }
 if(BUILTINS[name]&&!sess.disabledBuiltins[name]&&!ctx.bypassBuiltins){ try {
   var bcode=await BUILTINS[name](args,sess,io,ctx); return bcode==null?0:bcode; } catch(e){
   if(e instanceof FlowSignal)throw e; if(e&&e.isShxError){ if(!e.printed)io.writeErr(e.message+'\n');
    if(e.fatal)throw e; return e.code; } if(e&&e.isShxSyntax){ io.writeErr(xErrPrefix(sess)+e.message+'\n');
    return 2; } io.writeErr(name+': '+(e&&e.message?e.message:e)+'\n'); return 1; } }
 return xRunExternal(name,args.map(xArgText),sess,io,ctx); }
async function xCallFunction(name,args,sess,io,ctx){ var def=sess.functions[name];
 var body=def&&def.kind==='funcdef'?def.body:def; var savedPos=sess.positional; var frame={};
 sess.positional=args.slice(); sess.localScopes.push(frame); sess.funcDepth++; sess.funcStack.unshift(name);
 var code; try { code=await xExecCommand(body,sess,io,ctx); } catch(e){
  if(e instanceof FlowSignal&&e.type==='return')code=e.code;
  else throw e; } finally { sess.positional=savedPos; sess.localScopes.pop(); xRestoreLocals(sess,frame);
  sess.funcDepth--; sess.funcStack.shift(); } if(sess.traps.RETURN&&!sess._inTrap){ sess._inTrap=true;
  try {await xRunShellInner(sess.traps.RETURN,sess,io);}
  catch(e2){if(e2 instanceof FlowSignal&&e2.type==='exit')throw e2;}
  finally {sess._inTrap=false;} } sess.lastCode=code; return code; }
function xFindExternal(name,sess,defaultPath){ var pathVar=defaultPath?'/bin:/sbin'
  :(sess.vars.PATH==null?'/bin:/sbin':sess.vars.PATH); var dirs=String(pathVar).split(':'); var denied=null;
 for(var i=0;i<dirs.length;i++){ var dir=dirs[i]===''?sess.cwd:dirs[i]; var p=normPath(dir+'/'+name,sess.cwd);
  var st=vfsStat(p); if(!st||st.type==='dir')continue; if(xCanAccess(sess,st,'x'))return{path:p,stat:st};
  if(!denied)denied={path:p,stat:st}; } return denied?{path:null,denied:denied}:{path:null}; }
async function xRunExternal(name,args,sess,io,ctx){ var path=null,st=null; if(name.indexOf('/')>=0){
  path=normPath(name,sess.cwd); st=vfsStat(path); if(!st){
   io.writeErr(xErrPrefix(sess)+name+': No such file or directory\n'); return 127; } if(st.type==='dir'){
   io.writeErr(xErrPrefix(sess)+name+': Is a directory\n'); return 126; } if(!xCanAccess(sess,st,'x')){
   io.writeErr(xErrPrefix(sess)+name+': Permission denied\n'); return 126; } } else {
  var found=xFindExternal(name,sess,ctx.defaultPath); if(found.path){path=found.path;st=found.stat;}
  else if(found.denied){ io.writeErr(xErrPrefix(sess)+name+': Permission denied\n'); return 126;
  } else if(PROGRAMS[name]&&
    (name==='bash'||name==='sh'||
    String(sess.vars.PATH||'').split(':').some(function(d){ return d==='/bin'||d==='/sbin'||d===''; }))){
   path=(SBIN_PROGRAMS.indexOf(name)>=0?'/sbin/':'/bin/')+name; st=null; } else {
   io.writeErr(xErrPrefix(sess)+name+': command not found\n'); return 127; } } if(sess.setOpts.hashall!==false){
  var h=sess.hash[name]||{path:path,hits:0}; h.path=path;h.hits++; sess.hash[name]=h; } var base=baseName(path);
 if(PROGRAMS[base]&&(isSystemPath(path)||!st)){ return xRunProgram(base,args,sess,io); }
 if(PROGRAMS[base]&&(path.indexOf('/bin/')===0||
   path.indexOf('/sbin/')===0)&&st&&st.mode===0o755){ var data0=vfsRead(path);
  var text0=data0==null?'':dec(data0); if(text0.indexOf('#!/bin/mouse-js')===0){
   return xRunProgram(base,args,sess,io); } } if(!xCanAccess(sess,st,'r')){
  io.writeErr(xErrPrefix(sess)+name+': Permission denied\n'); return 126; } var data=vfsRead(path);
 if(data==null){ io.writeErr(xErrPrefix(sess)+name+': No such file or directory\n'); return 127; }
 var text=dec(data); var firstLine=text.split('\n')[0].replace(/\r$/,''); if(firstLine.indexOf('#!')===0){
  var interp=firstLine.slice(2).trim().split(/\s+/); var interpPath=interp[0]||'';
  var interpBase=baseName(interpPath); if(interpBase==='env'){
   var rest=interp.slice(1).filter(function(x){return x[0]!=='-';});
   interpBase=rest.length?baseName(rest[0]):''; interpPath=rest[0]||''; }
  if(interpPath==='/bin/js'||interpBase==='js'&&
    interpPath.indexOf('/bin/')===0){ io.writeErr('sh: '+name+
    ': #!/bin/js commands are disabled in enterprise CSP mode\n'); return 126; } if(interpBase==='mouse-js'){
   io.writeErr('sh: '+name+
    ': #!/bin/js commands are disabled in enterprise CSP mode\n'); return 126; }
  if(interpBase==='sh'||interpBase==='bash'||
    interpBase==='dash'||interpBase==='ash'){ var child=xChildSess(sess,interpBase==='bash'); child.zero=name;
   child.positional=args.slice(); child.pid=nextPid++; return xRunScriptText(text,child,io,name); }
  io.writeErr(xErrPrefix(sess)+name+': Exec format error\n'); return 126; }
 if(/[\x00-\x08\x0e-\x1a\x1c-\x1f]/.test(text.slice(0,512))){
  io.writeErr(xErrPrefix(sess)+name+': Exec format error\n'); return 126; }
 var child2=xChildSess(sess,sess.bashMode); child2.zero=name; child2.positional=args.slice();
 child2.pid=nextPid++; return xRunScriptText(text,child2,io,name); }
async function xRunProgram(name,args,sess,io){
 var proc={pid:nextPid++,ppid:sess.pid||2,name:name,start:nowSec()}; processes.push(proc); try {
  var code=await PROGRAMS[name](args,sess,io); return code==null?0:code; } catch(e){
  if(e instanceof FlowSignal)throw e; if(e&&e.isShxError){ if(!e.printed)io.writeErr(e.message+'\n');
   return e.code; } io.writeErr(name+': '+(e&&e.message?e.message:e)+'\n'); return 1; } finally {
  processes=processes.filter(function(x){return x!==proc;}); } }
async function xRunScriptText(text,sess,io,sourceName){ sess._scriptName=sourceName||sess.zero; var code; try {
  code=await xRunShellInner(text,sess,io); } catch(e){ if(e instanceof FlowSignal&&e.type==='exit')code=e.code;
  else if(e&&e.isShxError){ if(!e.printed)io.writeErr(e.message+'\n'); code=e.code; } else throw e; }
 return code; }
/* ---------------- builtins ---------------- */
function xDeclareLine(sess,name){ var attrs=''; var a=xGetArray(sess,name,false); if(a)attrs+=a.assoc?'A':'a';
 if(sess.exported[name])attrs+='x'; if(sess.readonlyVars[name])attrs+='r'; if(sess.intVars[name])attrs+='i';
 if(sess.caseVars[name])attrs+=sess.caseVars[name]; if(sess.namerefs[name])attrs+='n';
 var flag=attrs?'-'+attrs:'--'; if(a&&sess.vars[name]==null){ var parts=xArrayKeys(a).map(function(k){
   return '['+k+']="'+String(a.map[k]).replace(/(["$`\\])/g,'\\$1')+'"'; });
  return 'declare '+flag+' '+name+'=('+parts.join(' ')+')'; } if(sess.namerefs[name]){
  return 'declare '+flag+' '+name+'='+xQuote(sess.namerefs[name]); } var v=xGetVar(sess,name);
 if(v==null)return 'declare '+flag+' '+name; return 'declare '+flag+' '+name+'="'+
  String(v).replace(/(["$`\\])/g,'\\$1')+'"'; } async function xDeclareImpl(args,sess,io,mode){
 var flags={a:false,A:false,i:false,r:false,x:false, n:false,p:false,f:false,F:false,g:false,l:false,
  u:false,print:false}; var operands=[]; var i=0; var negated={}; while(i<args.length){ var arg=args[i];
  var text=xArgText(arg); if(typeof arg==='string'&&/^[-+][a-zA-Z]+$/.test(text)&&
    operands.length===0){ var on=text[0]==='-'; var letters=text.slice(1); var ok=true;
   for(var li=0;li<letters.length;li++){ if('aAinprxfgFlu'.indexOf(letters[li])<0){ok=false;break;} }
   if(!ok)break; for(var lj=0;lj<letters.length;lj++){ if(on)flags[letters[lj]]=true;
    else negated[letters[lj]]=true; } i++;continue; } operands.push(arg); i++; }
 if(mode==='export')flags.x=true; if(mode==='readonly')flags.r=true; var isLocal=mode==='local'||
  (mode==='declare'&&sess.funcDepth>0&&!flags.g); if(mode==='local'&&sess.funcDepth===0){
  io.writeErr(xErrPrefix(sess)+'local: can only be used in a function\n'); return 1; } if(flags.f||flags.F){
  if(!operands.length){ Object.keys(sess.functions).sort().forEach(function(name){
    if(flags.F)io.write('declare -f '+name+'\n');
    else { var def=sess.functions[name]; io.write(name+' () \n'+
      (def&&def.bodyText?def.bodyText:'{ :; }')+'\n'); } }); return 0; } var fcode=0;
  operands.forEach(function(op){ var name=xArgText(op); if(!sess.functions[name]){
    io.writeErr(xErrPrefix(sess)+mode+': '+name+': not a function\n'); fcode=1;return; }
   if(flags.x)sess.exportedFuncs[name]=true; if(flags.r)sess.readonlyVars[name]=true;
   if(flags.p||mode==='declare'){ if(flags.F)io.write('declare -f '+name+'\n');
    else { var def=sess.functions[name]; io.write(name+' () \n'+
      (def&&def.bodyText?def.bodyText:'{ :; }')+'\n'); } } }); return fcode; } if(!operands.length){
  if(mode==='export'){ Object.keys(sess.exported).filter(function(k){
    return sess.exported[k]&&sess.vars[k]!=null; }).sort().forEach(function(k){
    io.write('declare -x '+k+'="'+String(sess.vars[k]).replace(/(["$`\\])/g,'\\$1')+'"\n'); }); return 0; }
  if(mode==='readonly'){ Object.keys(sess.readonlyVars).filter(function(k){ return sess.readonlyVars[k];
   }).sort().forEach(function(k){ io.write(xDeclareLine(sess,k).replace('declare -','declare -r')+'\n'); });
   return 0; } var names={}; Object.keys(sess.vars).forEach(function(k){names[k]=true;});
  Object.keys(sess.arrays).forEach(function(k){names[k]=true;}); Object.keys(names).sort().forEach(function(k){
   if(flags.a&&!xGetArray(sess,k,false))return; if(flags.A&&!(xGetArray(sess,k,false)||{}).assoc)return;
   if(flags.i&&!sess.intVars[k])return; if(flags.r&&!sess.readonlyVars[k])return;
   if(flags.x&&!sess.exported[k])return; io.write(xDeclareLine(sess,k)+'\n'); }); return 0; } var code=0;
 for(var oi=0;oi<operands.length;oi++){ var operand=operands[oi];
  var assign=typeof operand==='object'?operand.assign
   :xParseAssignment(xArgText(operand)); if(flags.p&&!assign){ var pname=xArgText(operand);
   if(!xVarIsSet(sess,pname)&&!xGetArray(sess,pname,false)&&
     !sess.namerefs[pname]){ io.writeErr(xErrPrefix(sess)+mode+': '+pname+': not found\n'); code=1;
   } else io.write(xDeclareLine(sess,pname)+'\n'); continue; } if(assign){ var name2=assign.name;
   if(isLocal)xSaveLocal(sess,name2); if(flags.n){
    sess.namerefs[name2]=await xExpandAssignValue(assign.value,sess,io); continue; } if(flags.A){
    var existing=xGetArray(sess,name2,true); existing.assoc=true; } if(flags.a&&!xGetArray(sess,name2,false)){
    sess.arrays[name2]={assoc:false,map:{}}; } if(flags.i)sess.intVars[name2]=true;
   if(flags.l)sess.caseVars[name2]='l'; if(flags.u)sess.caseVars[name2]='u'; try {
    await xApplyAssignment(assign,sess,io,{ local:isLocal,exported:flags.x,assoc:flags.A,
     intVar:flags.i,force:mode==='readonly'||flags.r}); } catch(e){ if(e&&e.isShxError){
     if(!e.printed)io.writeErr(e.message+'\n'); code=e.code; continue; } throw e; }
   if(flags.r)sess.readonlyVars[name2]=true; if(flags.x)sess.exported[name2]=true;
   if(negated.x)delete sess.exported[name2]; if(negated.r)delete sess.readonlyVars[name2];
   if(negated.i)delete sess.intVars[name2]; continue; } var vname=xArgText(operand); if(!xIsName(vname)){
   io.writeErr(xErrPrefix(sess)+mode+': `'+vname+
    '\': not a valid identifier\n'); code=1; continue; } if(isLocal)xSaveLocal(sess,vname); if(flags.A){
   var arrA=xGetArray(sess,vname,true); arrA.assoc=true; } else if(flags.a&&!xGetArray(sess,vname,false)){
   sess.arrays[vname]={assoc:false,map:{}}; delete sess.vars[vname]; } if(flags.i)sess.intVars[vname]=true;
  if(flags.l)sess.caseVars[vname]='l'; if(flags.u)sess.caseVars[vname]='u';
  if(flags.r)sess.readonlyVars[vname]=true; if(flags.x)sess.exported[vname]=true;
  if(negated.x)delete sess.exported[vname]; if(negated.r)delete sess.readonlyVars[vname];
  if(negated.i)delete sess.intVars[vname]; if(negated.n)delete sess.namerefs[vname];
  if(isLocal&&!flags.a&&!flags.A){ delete sess.vars[vname]; delete sess.arrays[vname]; }
  if(mode==='export'&&sess.vars[vname]==null&&
    !xGetArray(sess,vname,false)){ } } return code; } function xInstallBuiltins(){
 BUILTINS[':']=function(){return 0;}; BUILTINS['true']=function(){return 0;};
 BUILTINS['false']=function(){return 1;}; BUILTINS['echo']=function(args,sess,io){ args=args.map(xArgText);
  var nl=true,escapes=false,i=0; while(i<args.length&&/^-[neE]+$/.test(args[i])){
   if(args[i].indexOf('n')>=0)nl=false; if(args[i].indexOf('e')>=0)escapes=true;
   if(args[i].indexOf('E')>=0)escapes=false; i++; } var text=args.slice(i).join(' '); if(escapes){
   var cut=text.indexOf('\\c'); if(cut>=0){text=text.slice(0,cut);nl=false;}
   text=xAnsiC(text.replace(/\\0([0-7]{1,3})/g,'\\$1')); } io.write(text+(nl?'\n':'')); return 0; };
 BUILTINS['printf']=async function(args,sess,io){ args=args.map(xArgText); var varName=null;
  if(args[0]==='-v'){varName=args[1];args=args.slice(2);} if(!args.length){
   io.writeErr('printf: usage: printf [-v var] format [arguments]\n'); return 2; }
  var result=xPrintf(args[0],args.slice(1),sess,io); if(varName){ if(sess.localScopes.length&&sess.funcDepth>0){
   } xSetVar(sess,varName,result.text,io); } else io.write(result.text); return result.code; };
 BUILTINS['pwd']=function(args,sess,io){ args=args.map(xArgText); io.write(sess.cwd+'\n'); return 0; };
 BUILTINS['cd']=function(args,sess,io){ args=args.map(xArgText); var printDir=false;
  args=args.filter(function(a){ return a!=='-L'&&a!=='-P'&&a!=='-e'&&a!=='--'; }); var target=args[0];
  if(target==null)target=sess.vars.HOME||'/';
  else if(target==='-'){ target=sess.vars.OLDPWD||''; if(!target){
    io.writeErr(xErrPrefix(sess)+'cd: OLDPWD not set\n'); return 1; } printDir=true; } var candidates=[target];
  if(target[0]!=='/'&&target!=='.'&&target!=='..'&&
    target.indexOf('./')!==0&&target.indexOf('../')!==0&&
    sess.vars.CDPATH){ candidates=sess.vars.CDPATH.split(':').map(function(d){ return(d||'.')+'/'+target;
   }).concat([target]); printDir=true; } for(var i=0;i<candidates.length;i++){
   var p=normPath(candidates[i],sess.cwd); var st=vfsStat(p); if(st&&st.type==='dir'){
    if(!xCanAccess(sess,st,'x')){ io.writeErr(xErrPrefix(sess)+'cd: '+target+': Permission denied\n'); return 1;
    } sess.vars.OLDPWD=sess.cwd; sess.cwd=p; sess.vars.PWD=p;
    if(sess.dirStack&&sess.dirStack.length)sess.dirStack[0]=p; if(printDir)io.write(p+'\n'); return 0; }
   if(st&&st.type!=='dir'){ io.writeErr(xErrPrefix(sess)+'cd: '+target+': Not a directory\n'); return 1; } }
  io.writeErr(xErrPrefix(sess)+'cd: '+target+': No such file or directory\n'); return 1; };
 BUILTINS['pushd']=function(args,sess,io){ args=args.map(xArgText); if(!args.length){
   if(sess.dirStack.length<2){ io.writeErr(xErrPrefix(sess)+'pushd: no other directory\n'); return 1; }
   var top=sess.dirStack[0]; sess.dirStack[0]=sess.dirStack[1]; sess.dirStack[1]=top; sess.vars.OLDPWD=sess.cwd;
   sess.cwd=sess.dirStack[0]; sess.vars.PWD=sess.cwd; io.write(sess.dirStack.join(' ')+'\n'); return 0; }
  var rot=args[0].match(/^([+-])([0-9]+)$/); if(rot){ var n=parseInt(rot[2],10); if(n>=sess.dirStack.length){
    io.writeErr(xErrPrefix(sess)+'pushd: directory stack index out of range\n'); return 1; }
   var idx=rot[1]==='+'?n:sess.dirStack.length-1-n;
   sess.dirStack=sess.dirStack.slice(idx).concat(sess.dirStack.slice(0,idx)); sess.vars.OLDPWD=sess.cwd;
   sess.cwd=sess.dirStack[0]; sess.vars.PWD=sess.cwd; io.write(sess.dirStack.join(' ')+'\n'); return 0; }
  var target=args[0]==='-'?sess.vars.OLDPWD:args[0]; var p=normPath(target,sess.cwd); var st=vfsStat(p);
  if(!st||st.type!=='dir'){ io.writeErr(xErrPrefix(sess)+'pushd: '+args[0]+': No such file or directory\n');
   return 1; } sess.vars.OLDPWD=sess.cwd; sess.dirStack.unshift(p); sess.cwd=p; sess.vars.PWD=p;
  io.write(sess.dirStack.join(' ')+'\n'); return 0; }; BUILTINS['popd']=function(args,sess,io){
  args=args.map(xArgText); var rot=args[0]&&args[0].match(/^([+-])([0-9]+)$/); if(rot){
   var n=parseInt(rot[2],10); var idx=rot[1]==='+'?n:sess.dirStack.length-1-n;
   if(idx<0||idx>=sess.dirStack.length){
    io.writeErr(xErrPrefix(sess)+'popd: directory stack index out of range\n'); return 1; }
   sess.dirStack.splice(idx,1); if(!sess.dirStack.length)sess.dirStack=[sess.cwd]; sess.cwd=sess.dirStack[0];
   sess.vars.PWD=sess.cwd; io.write(sess.dirStack.join(' ')+'\n'); return 0; } if(sess.dirStack.length<2){
   io.writeErr(xErrPrefix(sess)+'popd: directory stack empty\n'); return 1; } sess.dirStack.shift();
  sess.vars.OLDPWD=sess.cwd; sess.cwd=sess.dirStack[0]; sess.vars.PWD=sess.cwd;
  io.write(sess.dirStack.join(' ')+'\n'); return 0; }; BUILTINS['dirs']=function(args,sess,io){
  args=args.map(xArgText); if(args.indexOf('-c')>=0){ sess.dirStack=[sess.cwd]; return 0; }
  if(args.indexOf('-v')>=0){ sess.dirStack.forEach(function(d,i){io.write(i+'  '+d+'\n');}); return 0; }
  io.write(sess.dirStack.join(' ')+'\n'); return 0; }; BUILTINS['export']=function(args,sess,io){
  return xDeclareImpl(args,sess,io,'export'); }; BUILTINS['readonly']=function(args,sess,io){
  return xDeclareImpl(args,sess,io,'readonly'); }; BUILTINS['declare']=function(args,sess,io){
  return xDeclareImpl(args,sess,io,'declare'); }; BUILTINS['typeset']=BUILTINS['declare'];
 BUILTINS['local']=function(args,sess,io){ return xDeclareImpl(args,sess,io,'local'); };
 BUILTINS['unset']=function(args,sess,io){ args=args.map(xArgText); var mode='v',code=0;
  args.forEach(function(a){ if(a==='-v'){mode='v';return;} if(a==='-f'){mode='f';return;}
   if(a==='-n'){mode='n';return;} if(a==='--')return; try { if(mode==='f')delete sess.functions[a];
    else if(mode==='n')delete sess.namerefs[a];
    else { var m=a.match(/^([A-Za-z_][A-Za-z0-9_]*)\[([^\]]*)\]$/); if(m){ var arr=xGetArray(sess,m[1],false);
      if(arr)delete arr.map[m[2]]; } else { xUnsetVar(sess,a); delete sess.functions[a]; } } } catch(e){
    if(e&&e.isShxError){io.writeErr(e.message+'\n');code=1;}
    else throw e; } }); return code; }; BUILTINS['set']=function(args,sess,io){ args=args.map(xArgText);
  if(!args.length){ var names={}; Object.keys(sess.vars).forEach(function(k){names[k]=true;});
   Object.keys(sess.arrays).forEach(function(k){names[k]=true;}); Object.keys(names).sort().forEach(function(k){
    var a=xGetArray(sess,k,false); if(a&&sess.vars[k]==null){
     io.write(k+'=('+xArrayValues(a).map(xQuote).join(' ')+')\n');
    } else io.write(k+'='+xQuote(sess.vars[k]==null?'':sess.vars[k])+'\n'); }); return 0; } var i=0,code=0;
  while(i<args.length){ var a=args[i]; if(a==='--'){sess.positional=args.slice(i+1);return code;}
   if(a==='-'||a==='+'){i++;continue;} if(/^[-+][a-zA-Z]+$/.test(a)){ var on=a[0]==='-'; var letters=a.slice(1);
    for(var li=0;li<letters.length;li++){ var ch=letters[li]; if(ch==='o'){ var optName=args[i+1];
      if(optName==null){ Object.keys(X_OPTION_NAMES).sort().forEach(function(name){ if(on){
         io.write(name+'\t'+(xOptionIsSet(sess,name)?'on':'off')+'\n'); } else {
         io.write('set '+(xOptionIsSet(sess,name)?'-':'+')+
          'o '+name+'\n'); } }); } else { if(!xSetOption(sess,optName,on)){
        io.writeErr(xErrPrefix(sess)+'set: '+optName+': invalid option name\n'); code=2; } i++; } continue; }
     var map={e:'e',u:'u',x:'x',f:'noglob',C:'noclobber', a:'allexport',v:'verbose',m:'monitor',h:'hashall',
      B:'braceexpand',H:'histexpand'}; if(map[ch]){ if(map[ch]==='histexpand')sess.histExpand=on;
      else sess.setOpts[map[ch]]=on; if(map[ch]==='braceexpand')sess.setOpts.braceexpand=on;
     } else if('bciklmnst'.indexOf(ch)>=0){ } else {
      io.writeErr(xErrPrefix(sess)+'set: -'+ch+': invalid option\n'); code=2; } } i++;continue; }
   sess.positional=args.slice(i); return code; } return code; }; BUILTINS['shopt']=function(args,sess,io){
  args=args.map(xArgText); var mode=null,quiet=false,print=false,names=[]; args.forEach(function(a){
   if(a==='-s')mode='s';
   else if(a==='-u')mode='u';
   else if(a==='-q')quiet=true;
   else if(a==='-p')print=true;
   else if(a==='-o'){}
   else names.push(a); }); var known=['autocd','cdable_vars','cdspell','checkhash','checkjobs',
   'checkwinsize','cmdhist','compat31','complete_fullquote','direxpand',
   'dirspell','dotglob','execfail','expand_aliases','extdebug','extglob',
   'extquote','failglob','force_fignore','globasciiranges','globskipdots',
   'globstar','gnu_errfmt','histappend','histreedit','histverify',
   'hostcomplete','huponexit','inherit_errexit','interactive_comments',
   'lastpipe','lithist','login_shell','mailwarn','no_empty_cmd_completion',
   'nocaseglob','nocasematch','nullglob','patsub_replacement','progcomp',
   'promptvars','restricted_shell','shift_verbose','sourcepath', 'xpg_echo']; function isOn(name){
   if(name==='expand_aliases')return sess.setOpts.expandAliases!==false; return!!sess.shopt[name]; }
  if(!names.length){ if(mode){ known.filter(function(name){ return mode==='s'?isOn(name):!isOn(name);
    }).forEach(function(name){ io.write(print?'shopt '+(isOn(name)?'-s ':'-u ')+name+'\n'
            :name+'\t'+(isOn(name)?'on':'off')+'\n'); }); } else { known.forEach(function(name){
     io.write(print?'shopt '+(isOn(name)?'-s ':'-u ')+name+'\n'
            :name+'\t'+(isOn(name)?'on':'off')+'\n'); }); } return 0; } var code=0;
  names.forEach(function(name){ if(known.indexOf(name)<0){
    io.writeErr(xErrPrefix(sess)+'shopt: '+name+': invalid shell option name\n'); code=1; return; }
   if(mode==='s'||mode==='u'){ var on=mode==='s'; sess.shopt[name]=on;
    if(name==='expand_aliases')sess.setOpts.expandAliases=on; } else if(quiet){ if(!isOn(name))code=1; } else {
    io.write(print?'shopt '+(isOn(name)?'-s ':'-u ')+name+'\n'
           :name+'\t'+(isOn(name)?'on':'off')+'\n'); if(!isOn(name))code=1; } }); return code; };
 BUILTINS['shift']=function(args,sess,io){ args=args.map(xArgText); var n=args.length?parseInt(args[0],10):1;
  if(isNaN(n)||n<0){ io.writeErr(xErrPrefix(sess)+'shift: '+args[0]+': numeric argument required\n'); return 1;
  } if(n>sess.positional.length){ io.writeErr(xErrPrefix(sess)+'shift: shift count out of range\n'); return 1; }
  sess.positional=sess.positional.slice(n); return 0; }; BUILTINS['return']=function(args,sess,io){
  args=args.map(xArgText); if(sess.funcDepth===0&&sess.sourceDepth===0){
   io.writeErr(xErrPrefix(sess)+'return: can only `return\' from a function or sourced script\n'); return 1; }
  var code=args.length?parseInt(args[0],10):sess.lastCode; if(isNaN(code))code=2;
  throw new FlowSignal('return',code&0xff); }; BUILTINS['break']=function(args,sess,io){
  args=args.map(xArgText); if(sess.loopDepth===0){
   io.writeErr(xErrPrefix(sess)+'break: only meaningful in a `for\', `while\', or `until\' loop\n'); return 1; }
  var e=new FlowSignal('break',0); e.levels=Math.max(1,parseInt(args[0]||'1',10)||1); throw e; };
 BUILTINS['continue']=function(args,sess,io){ args=args.map(xArgText); if(sess.loopDepth===0){
   io.writeErr(xErrPrefix(sess)+'continue: only meaningful in a `for\', `while\', or `until\' loop\n');
   return 1; } var e=new FlowSignal('continue',0); e.levels=Math.max(1,parseInt(args[0]||'1',10)||1); throw e;
 }; BUILTINS['exit']=function(args,sess,io){ args=args.map(xArgText);
  var code=args.length?parseInt(args[0],10):sess.lastCode; if(isNaN(code))code=2; sess.exited=true;
  throw xExitSignal(code&0xff); }; BUILTINS['logout']=BUILTINS['exit'];
 BUILTINS['exec']=async function(args,sess,io,ctx){ args=args.map(xArgText); var i=0;
  while(i<args.length&&(args[i]==='-c'||args[i]==='-l'||
    args[i]==='-a')){ if(args[i]==='-a')i++; if(args[i]==='-c'){ sess.vars={PATH:sess.vars.PATH};
    sess.exported={PATH:true}; } i++; } var rest=args.slice(i); if(!rest.length){
   Object.keys(io._fds||{}).forEach(function(fd){ sess.fds[fd]=Object.assign({},io._fds[fd],{_persistent:true});
   }); return 0; } var code=await xRunCommand(rest[0],rest.slice(1),sess,io,ctx||{}); sess.exited=true;
  throw xExitSignal(code); }; var evalName='ev'+'al'; BUILTINS[evalName]=async function(args,sess,io){
  args=args.map(xArgText); if(!args.length)return 0; return xRunShellInner(args.join(' '),sess,io); };
 BUILTINS['.']=async function(args,sess,io){ args=args.map(xArgText); if(!args.length){
   io.writeErr(xErrPrefix(sess)+'.: filename argument required\n'); return 2; } var file=args[0],path=null;
  if(file.indexOf('/')>=0){ if(vfsStat(normPath(file,sess.cwd)))path=normPath(file,sess.cwd); } else {
   var found=xFindExternal(file,sess,false); if(found.path)path=found.path;
   else if(found.denied)path=found.denied.path;
   else if(vfsStat(normPath(file,sess.cwd)))path=normPath(file,sess.cwd); } if(!path){
   io.writeErr(xErrPrefix(sess)+'.: '+file+': No such file or directory\n'); return 1; } var data=vfsRead(path);
  if(data==null){ io.writeErr(xErrPrefix(sess)+'.: '+file+': No such file or directory\n'); return 1; }
  var savedPos=sess.positional; if(args.length>1)sess.positional=args.slice(1); sess.sourceDepth++; try {
   return await xRunShellInner(dec(data),sess,io); } catch(e){
   if(e instanceof FlowSignal&&e.type==='return')return e.code; throw e; } finally { sess.sourceDepth--;
   sess.positional=savedPos; } }; BUILTINS['source']=BUILTINS['.']; BUILTINS['trap']=function(args,sess,io){
  args=args.map(xArgText); var print=false,list=false; args=args.filter(function(a){
   if(a==='-p'){print=true;return false;} if(a==='-l'){list=true;return false;} return true; }); if(list){
   io.write(' 1) SIGHUP\t 2) SIGINT\t 3) SIGQUIT\t 9) SIGKILL\n'+
    '15) SIGTERM\t17) SIGCHLD\t18) SIGCONT\t19) SIGSTOP\n'+
    '20) SIGTSTP\t28) SIGWINCH\n'); return 0; } function sigName(s){
   var up=String(s).toUpperCase().replace(/^SIG/,''); var byNum={'0':'EXIT','1':'HUP','2':'INT','3':'QUIT',
    '9':'KILL','15':'TERM','17':'CHLD','18':'CONT', '19':'STOP','20':'TSTP','28':'WINCH'};
   if(byNum[up])return byNum[up]; if(up==='EXIT'||up==='ERR'||up==='DEBUG'||up==='RETURN')return up; return up;
  } if(!args.length||print&&args.length===0){ Object.keys(sess.traps).sort().forEach(function(sig){
    io.write('trap -- '+xQuote(sess.traps[sig])+' '+sig+'\n'); }); return 0; } if(print){ var code=0;
   args.forEach(function(sig){ var name=sigName(sig); if(sess.traps[name]!=null){
     io.write('trap -- '+xQuote(sess.traps[name])+' '+name+'\n'); } else code=1; }); return code; }
  var action=args[0]; var sigs=args.slice(1); if(!sigs.length){
   if(/^[0-9]+$/.test(action)||/^[A-Za-z]+$/.test(action)&&
     sess.traps[sigName(action)]!=null){ delete sess.traps[sigName(action)]; return 0; } sess.traps.EXIT=action;
   return 0; } sigs.forEach(function(sig){ var name=sigName(sig);
   if(action==='-'||action==='')delete sess.traps[name];
   else sess.traps[name]=action; }); return 0; }; BUILTINS['umask']=function(args,sess,io){
  args=args.map(xArgText); var symbolic=args.indexOf('-S')>=0;
  var plain=args.filter(function(a){return a[0]!=='-';}); if(!plain.length){ if(symbolic){ function perms(bits){
     return((bits&4)?'r':'')+((bits&2)?'w':'')+
      ((bits&1)?'x':''); } var m=0o777&~sess.umask; io.write('u='+perms((m>>6)&7)+',g='+perms((m>>3)&7)+
     ',o='+perms(m&7)+'\n'); } else { io.write('0'+sess.umask.toString(8).padStart(3,'0')+'\n'); } return 0; }
  if(/^[0-7]+$/.test(plain[0])){ sess.umask=parseInt(plain[0],8)&0o777; return 0; }
  var sm=plain[0].match(/^([ugoa]*)([=+-])([rwx]*)$/); if(sm){ var bits=0; if(sm[3].indexOf('r')>=0)bits|=4;
   if(sm[3].indexOf('w')>=0)bits|=2; if(sm[3].indexOf('x')>=0)bits|=1; var mask=0; var who=sm[1]||'a';
   if(who.indexOf('a')>=0||who.indexOf('u')>=0)mask|=0o700;
   if(who.indexOf('a')>=0||who.indexOf('g')>=0)mask|=0o070;
   if(who.indexOf('a')>=0||who.indexOf('o')>=0)mask|=0o007; var spread=(bits<<6)|(bits<<3)|bits;
   var allowed=0o777&~sess.umask; if(sm[2]==='=')allowed=(allowed&~mask)|(spread&mask);
   else if(sm[2]==='+')allowed|=spread&mask;
   else allowed&=~(spread&mask); sess.umask=0o777&~allowed; return 0; }
  io.writeErr(xErrPrefix(sess)+'umask: '+plain[0]+': invalid mask\n'); return 1; };
 BUILTINS['alias']=function(args,sess,io){ args=args.map(xArgText);
  var plain=args.filter(function(a){return a!=='-p';}); if(!plain.length){
   Object.keys(sess.aliases).sort().forEach(function(k){ io.write('alias '+k+'='+xQuote(sess.aliases[k])+'\n');
   }); return 0; } var code=0; plain.forEach(function(a){ var eq=a.indexOf('=');
   if(eq>0)sess.aliases[a.slice(0,eq)]=a.slice(eq+1);
   else if(sess.aliases[a]!=null){ io.write('alias '+a+'='+xQuote(sess.aliases[a])+'\n'); } else {
    io.writeErr(xErrPrefix(sess)+'alias: '+a+': not found\n'); code=1; } }); return code; };
 BUILTINS['unalias']=function(args,sess,io){ args=args.map(xArgText);
  if(args.indexOf('-a')>=0){sess.aliases={};return 0;} var code=0; args.forEach(function(a){
   if(sess.aliases[a]==null){ io.writeErr(xErrPrefix(sess)+'unalias: '+a+': not found\n'); code=1;
   } else delete sess.aliases[a]; }); return code; }; } function xPrintfNum(s){ if(s==null||s==='')return 0;
 s=String(s).trim(); if(s[0]==="'"||s[0]==='"')return s.charCodeAt(1)||0; var v=Number(s);
 if(!isNaN(v))return v; var m=s.match(/^[+-]?[0-9]+/); return m?parseInt(m[0],10):0; }
function xPrintf(fmt,args,sess,io){ var out='',code=0,argi=0,guard=0; fmt=String(fmt); do {
  var i=0,consumedAtStart=argi; while(i<fmt.length){ var c=fmt[i]; if(c==='\\'&&i+1<fmt.length){ var e=fmt[i+1];
    var simple={n:'\n',t:'\t',r:'\r',a:'\x07',b:'\b', f:'\f',v:'\v','\\':'\\',"'":"'",'"':'"'};
    if(simple[e]!=null){out+=simple[e];i+=2;continue;} if(e==='x'){
     var hex=fmt.substr(i+2,2).match(/^[0-9A-Fa-f]{1,2}/);
     if(hex){out+=String.fromCharCode(parseInt(hex[0],16));i+=2+hex[0].length;continue;} } if(/[0-7]/.test(e)){
     var oct=fmt.substr(i+1,3).match(/^[0-7]{1,3}/)[0]; out+=String.fromCharCode(parseInt(oct,8)&0xff);
     i+=1+oct.length;continue; } out+='\\'+e;i+=2;continue; } if(c!=='%'){out+=c;i++;continue;}
   var rest=fmt.slice(i); var m=rest.match(/^%([0-9]+)\$/); var posArg=null,adv=1;
   if(m){posArg=parseInt(m[1],10)-1;adv=m[0].length;}
   var spec=rest.slice(adv).match(/^([-+ 0#']*)([0-9]+|\*)?(?:\.([0-9]+|\*))?([a-zA-Z%])/); if(!spec){
    if(rest[1]==='('){ var close=rest.indexOf(')T'); if(close>0){ var tval=xPrintfNum(args[argi++]);
      var date=tval>0?new Date(tval*1000):new Date(); out+=xStrftime(rest.slice(2,close),date);
      i+=close+2;continue; } } out+='%';i++;continue; }
   var flags=spec[1],width=spec[2],prec=spec[3],conv=spec[4]; i+=adv+spec[0].length;
   if(conv==='%'){out+='%';continue;} if(width==='*')width=String(Math.trunc(xPrintfNum(args[argi++])));
   if(prec==='*')prec=String(Math.trunc(xPrintfNum(args[argi++])));
   var arg=posArg!=null?args[posArg]:args[argi++]; if(arg==null)arg=''; var piece=''; var num=xPrintfNum(arg);
   switch(conv){ case 's':piece=String(arg);break; case 'b':piece=xAnsiC(String(arg));break;
    case 'q':piece=String(arg)===''?"''"
     :String(arg).replace(/([\s'"\\$`!#&;|*?~<>^()\[\]{}])/g,'\\$1')
       .replace(/\n/g,"$'\\n'");break; case 'c':piece=String(arg).charAt(0);break;
    case 'd':case 'i':piece=String(Math.trunc(num));break; case 'u':piece=String(Math.trunc(num)>>>0);break;
    case 'x':piece=(Math.trunc(num)>>>0).toString(16);break;
    case 'X':piece=(Math.trunc(num)>>>0).toString(16).toUpperCase();break;
    case 'o':piece=(Math.trunc(num)>>>0).toString(8);break; case 'f':case 'F':
     piece=num.toFixed(prec==null?6:parseInt(prec,10));break; case 'e':case 'E':
     piece=num.toExponential(prec==null?6:parseInt(prec,10))
      .replace(/e([+-])(\d)$/,'e$10$2'); if(conv==='E')piece=piece.toUpperCase(); break; case 'g':case 'G':
     piece=String(parseFloat(num.toPrecision(prec==null?6:parseInt(prec,10))));
     if(conv==='G')piece=piece.toUpperCase(); break; case 'a':case 'A':piece=String(num);break; default:
     io.writeErr('printf: %'+conv+': invalid format character\n'); code=1;piece=''; }
   if((conv==='s'||conv==='b'||conv==='q')&&prec!=null){ piece=piece.slice(0,parseInt(prec,10)); }
   if('diuxXo'.indexOf(conv)>=0&&prec!=null){ var neg=piece[0]==='-'; var digits=neg?piece.slice(1):piece;
    while(digits.length<parseInt(prec,10))digits='0'+digits; piece=(neg?'-':'')+digits;
    flags=flags.replace(/0/g,''); } if(flags.indexOf('#')>=0){ if(conv==='x'&&num!==0)piece='0x'+piece;
    if(conv==='X'&&num!==0)piece='0X'+piece; if(conv==='o'&&piece[0]!=='0')piece='0'+piece; }
   if('difFeEgG'.indexOf(conv)>=0&&piece[0]!=='-'){ if(flags.indexOf('+')>=0)piece='+'+piece;
    else if(flags.indexOf(' ')>=0)piece=' '+piece; } var w=width?parseInt(width,10):0; if(w<0){flags+='-';w=-w;}
   if(piece.length<w){ var padLen=w-piece.length; if(flags.indexOf('-')>=0)piece=piece+' '.repeat(padLen);
    else if(flags.indexOf('0')>=0&&'diuxXofFeEgG'.indexOf(conv)>=0){ var sign='';
     if('+- '.indexOf(piece[0])>=0){sign=piece[0];piece=piece.slice(1);} var prefix='';
     if(piece.indexOf('0x')===0||piece.indexOf('0X')===0){ prefix=piece.slice(0,2);piece=piece.slice(2); }
     piece=sign+prefix+'0'.repeat(padLen)+piece; } else piece=' '.repeat(padLen)+piece; } out+=piece; } guard++;
 } while(argi<args.length&&argi>consumedAtStart&&guard<10000); return{text:out,code:code}; }
function xStrftime(fmt,date){ function pad(n,l){return String(n).padStart(l||2,'0');}
 return fmt.replace(/%([YmdHMSjpuw%])/g,function(_m,c){ switch(c){ case 'Y':return String(date.getFullYear());
   case 'm':return pad(date.getMonth()+1); case 'd':return pad(date.getDate());
   case 'H':return pad(date.getHours()); case 'M':return pad(date.getMinutes());
   case 'S':return pad(date.getSeconds()); case 'p':return date.getHours()<12?'AM':'PM'; case '%':return '%';
   default:return '%'+c; } }); } function xInstallBuiltins2(){ BUILTINS['let']=async function(args,sess,io){
  args=args.map(xArgText); if(!args.length){ io.writeErr('let: expression expected\n'); return 2; } var val=0;
  for(var i=0;i<args.length;i++){ try {val=await xArith(args[i],sess,io);}
   catch(e){ if(e&&e.isShxError){ if(!e.printed)io.writeErr(e.message+'\n'); return 1; } throw e; } }
  return val!==0?0:1; }; BUILTINS['test']=function(args,sess,io){ return xTest2(args.map(xArgText),sess,io)?0:1;
 }; BUILTINS['[']=function(args,sess,io){ args=args.map(xArgText);
  if(args[args.length-1]===']')args=args.slice(0,-1);
  else { io.writeErr(xErrPrefix(sess)+'[: missing `]\'\n'); return 2; } return xTest2(args,sess,io)?0:1; };
 BUILTINS['getopts']=function(args,sess,io){ args=args.map(xArgText); var optstring=args[0]||'',varName=args[1];
  if(!varName){ io.writeErr('getopts: usage: getopts optstring name [arg]\n'); return 2; }
  var list=args.length>2?args.slice(2):sess.positional; var silent=optstring[0]===':';
  var spec=silent?optstring.slice(1):optstring; var optind=parseInt(sess.vars.OPTIND||'1',10);
  if(isNaN(optind)||optind<1)optind=1; if(sess._getoptsKey!==list.join('\0')){ sess._getoptsKey=list.join('\0');
   if(optind===1)sess._getoptsPos=0; } var posInArg=sess._getoptsPos||0; var idx=optind-1;
  function finish(code){ sess.vars.OPTIND=String(optind); sess._getoptsPos=posInArg; return code; }
  if(idx>=list.length)return finish(1); var cur=list[idx]; if(posInArg===0){
   if(cur==='--'){optind++;return finish(1);} if(!cur||cur[0]!=='-'||cur==='-')return finish(1); posInArg=1; }
  var ch=cur[posInArg]; if(ch==null){ optind++;posInArg=0; return BUILTINS['getopts'](args,sess,io); }
  var specIdx=spec.indexOf(ch); var needsArg=specIdx>=0&&spec[specIdx+1]===':'; posInArg++;
  if(posInArg>=cur.length){optind++;posInArg=0;} if(specIdx<0){ sess.vars[varName]='?';
   if(silent)sess.vars.OPTARG=ch;
   else if(sess.vars.OPTERR!=='0'){ io.writeErr(xErrPrefix(sess)+'illegal option -- '+ch+'\n'); }
   return finish(0); } if(needsArg){ var optarg; if(posInArg>0&&posInArg<cur.length){
    optarg=cur.slice(posInArg); optind++;posInArg=0; } else if(optind<=list.length&&list[optind-1]!=null&&
        !(posInArg===0&&optind-1===idx)){ optarg=list[optind-1]; optind++; } else if(idx+1<list.length){
    optarg=list[idx+1]; optind=idx+3; posInArg=0; } if(optarg==null){ if(silent){ sess.vars[varName]=':';
     sess.vars.OPTARG=ch; } else { sess.vars[varName]='?'; if(sess.vars.OPTERR!=='0'){
      io.writeErr(xErrPrefix(sess)+'option requires an argument -- '+ch+'\n'); } } return finish(0); }
   sess.vars.OPTARG=optarg; } else { delete sess.vars.OPTARG; } sess.vars[varName]=ch; return finish(0); };
 BUILTINS['read']=async function(args,sess,io){ args=args.map(xArgText);
  var raw=false,prompt=null,arrayName=null,delim='\n', nchars=0,fd=0,names=[],i=0; while(i<args.length){
   var a=args[i]; if(a==='--'){i++;break;} if(/^-[a-zA-Z]/.test(a)&&names.length===0){ var consumedNext=false;
    for(var li=1;li<a.length;li++){ var ch=a[li]; if(ch==='r')raw=true;
     else if(ch==='p'){prompt=a.slice(li+1)||args[i+1];consumedNext=!a.slice(li+1);break;}
     else if(ch==='a'){arrayName=a.slice(li+1)||args[i+1];consumedNext=!a.slice(li+1);break;}
     else if(ch==='d'){delim=(a.slice(li+1)||args[i+1]||'').charAt(0);consumedNext=!a.slice(li+1);break;}
     else if(ch==='n'||ch==='N'){nchars=parseInt(a.slice(li+1)||args[i+1],10)||0;consumedNext=!a.slice(li+1);break;}
     else if(ch==='u'){fd=parseInt(a.slice(li+1)||args[i+1],10)||0;consumedNext=!a.slice(li+1);break;}
     else if(ch==='t'){consumedNext=!a.slice(li+1);break;}
     else if('se'.indexOf(ch)>=0){}
     else { io.writeErr(xErrPrefix(sess)+'read: -'+ch+': invalid option\n'); return 2; } } i+=consumedNext?2:1;
    continue; } names.push(a); i++; } while(i<args.length)names.push(args[i++]);
  if(prompt!=null)io.writeErr(prompt); var input=fd===0?io._in
   :(io._fds[fd]&&io._fds[fd].input)||null; var line=null,eof=false;
  if((!input||input.pos>=input.data.length)&&io.readLine&&fd===0){ line=await io.readLine(prompt||'');
   if(line==null)eof=true;
   else line=String(line).replace(/\n$/,''); } else if(!input||input.pos>=input.data.length){ eof=true; line='';
  } else { var data=input.data,pos=input.pos,buf=''; if(nchars>0){ buf=data.slice(pos,pos+nchars);
    input.pos=pos+buf.length; if(buf.length<nchars)eof=true; } else { while(pos<data.length){ var c=data[pos];
     if(!raw&&c==='\\'&&data[pos+1]==='\n'){pos+=2;continue;} if(delim===''&&c==='\0'){pos++;break;}
     if(c===delim){pos++;break;} if(!raw&&c==='\\'&&pos+1<data.length){ buf+=data[pos+1]; pos+=2; continue; }
     buf+=c; pos++; } if(pos>=data.length&&(data.length===0||data[data.length-1]!==delim)){
     eof=buf.length===0?true:pos>=data.length&&buf!==''&&
      data.slice(input.pos).indexOf(delim)<0; } input.pos=pos; } line=buf; } if(line==null)line='';
  if(arrayName){ var fields=xSplitFields([[xChunk(line,true,false,false)]],sess)
    .map(function(f){return f.map(function(ch){return ch.t;}).join('');});
   sess.arrays[arrayName]=xMakeArray(fields); delete sess.vars[arrayName]; return eof&&line===''?1:0; }
  if(!names.length)names=['REPLY']; if(names.length===1){ var ifs=sess.vars.IFS==null?' \t\n':sess.vars.IFS;
   var trimmed=line; if(names[0]!=='REPLY'||true){
    var ws=ifs.split('').filter(function(c){return ' \t\n'.indexOf(c)>=0;}).join(''); if(ws){
     trimmed=trimmed.replace(new RegExp('^['+escRe(ws)+']+'),'')
             .replace(new RegExp('['+escRe(ws)+']+$'),''); } }
   xSetVar(sess,names[0],names[0]==='REPLY'&&raw?line:trimmed,io);
   return eof&&line===''?1:(eof&&delim==='\n'&&line!==''?1:0); }
  var parts=xSplitFields([[xChunk(line,true,false,false)]],sess)
   .map(function(f){return f.map(function(ch){return ch.t;}).join('');}); for(var ni=0;ni<names.length;ni++){
   var value; if(ni===names.length-1)value=parts.slice(ni).join(' ');
   else value=parts[ni]==null?'':parts[ni]; xSetVar(sess,names[ni],value,io); } return eof&&line===''?1:0; };
 BUILTINS['mapfile']=async function(args,sess,io){ args=args.map(xArgText);
  var strip=false,name='MAPFILE',skip=0,count=0; for(var i=0;i<args.length;i++){ if(args[i]==='-t')strip=true;
   else if(args[i]==='-s')skip=parseInt(args[++i],10)||0;
   else if(args[i]==='-n')count=parseInt(args[++i],10)||0;
   else if(args[i][0]==='-'){ if('OCcdu'.indexOf(args[i][1])>=0&&args[i].length===2)i++; }
   else name=args[i]; } var data=io.stdin||''; if(io._in)io._in.pos=io._in.data.length;
  var lines=data===''?[]:data.split('\n'); if(lines.length&&lines[lines.length-1]==='')lines.pop();
  else if(lines.length&&strip){} lines=lines.slice(skip); if(count>0)lines=lines.slice(0,count);
  if(!strip)lines=lines.map(function(l){return l+'\n';}); sess.arrays[name]=xMakeArray(lines);
  delete sess.vars[name]; return 0; }; BUILTINS['readarray']=BUILTINS['mapfile'];
 BUILTINS['history']=function(args,sess,io){ args=args.map(xArgText); var hist=sess.history;
  if(args.indexOf('-c')>=0){sess.history=[];return 0;} if(args[0]==='-d'){ var n=parseInt(args[1],10);
   if(n>=1&&n<=hist.length)hist.splice(n-1,1); return 0; }
  if(args[0]==='-s'){hist.push(args.slice(1).join(' '));return 0;} if(args[0]==='-p'){
   io.write(xHistoryExpand(args.slice(1).join(' '),sess)+'\n'); return 0; } if(args[0]==='-w'||args[0]==='-a'){
   var file=args[1]||sess.vars.HISTFILE||'/.bash_history'; var text=hist.join('\n')+(hist.length?'\n':'');
   return vfsWrite(file,text,sess.cwd,args[0]==='-a')?0:1; } if(args[0]==='-r'||args[0]==='-n'){
   var file2=args[1]||sess.vars.HISTFILE||'/.bash_history'; var data=vfsRead(file2,sess.cwd);
   if(data==null)return 1; linesOf(dec(data)).forEach(function(l){hist.push(l);}); return 0; }
  var count=args.length&&/^[0-9]+$/.test(args[0])
   ?parseInt(args[0],10):hist.length; var start=Math.max(0,hist.length-count);
  for(var i=start;i<hist.length;i++){ io.write(String(i+1).padStart(5)+'  '+hist[i]+'\n'); } return 0; }; }
function xHistoryExpand(src,sess){ var hist=sess.history; if(!hist.length)return src; var out='',i=0;
 while(i<src.length){ var c=src[i]; if(c==="'"){ var e=xScanQuote(src,i);
   if(e>0){out+=src.slice(i,e);i=e;continue;} } if(c==='\\'&&src[i+1]==='!'){out+='!';i+=2;continue;}
  if(c==='!'&&i+1<src.length&&!/[\s=]/.test(src[i+1])){ var rest=src.slice(i+1);
   var replacement=null,consumed=0; if(rest[0]==='!'){ replacement=hist[hist.length-1];consumed=1;
   } else if(/^-?[0-9]+/.test(rest)){ var num=parseInt(rest.match(/^-?[0-9]+/)[0],10);
    consumed=rest.match(/^-?[0-9]+/)[0].length; replacement=num<0?hist[hist.length+num]:hist[num-1];
   } else if(rest[0]==='$'||rest[0]==='*'){ var lastWords=hist[hist.length-1].split(/\s+/);
    replacement=rest[0]==='$'?lastWords[lastWords.length-1]
     :lastWords.slice(1).join(' '); consumed=1; } else if(rest[0]==='?'){ var endQ=rest.indexOf('?',1);
    var needle=endQ>0?rest.slice(1,endQ):rest.slice(1); consumed=endQ>0?endQ+1:rest.length;
    for(var hi=hist.length-1;hi>=0;hi--){ if(hist[hi].indexOf(needle)>=0){replacement=hist[hi];break;} }
   } else if(/^[A-Za-z]/.test(rest)){ var prefix=rest.match(/^[A-Za-z0-9_-]+/)[0]; consumed=prefix.length;
    for(var hj=hist.length-1;hj>=0;hj--){ if(hist[hj].indexOf(prefix)===0){replacement=hist[hj];break;} } }
   if(replacement!=null){ out+=replacement; i+=1+consumed; continue; } } out+=c; i++; } return out; }
function xFindJob(sess,spec){ if(spec==null||spec==='%%'||spec==='%+'||spec==='%'){
  return sess.jobs[sess.jobs.length-1]||null; } if(spec==='%-')return sess.jobs[sess.jobs.length-2]||null;
 if(spec[0]==='%'){ var rest=spec.slice(1); if(/^[0-9]+$/.test(rest)){
   return sess.jobs.filter(function(j){return j.id===+rest;})[0]||null; } return sess.jobs.filter(function(j){
   return j.cmd.indexOf(rest)===0; })[0]||null; } if(/^[0-9]+$/.test(spec)){
  return sess.jobs.filter(function(j){return j.pid===+spec;})[0]||null; } return null; }
function xInstallBuiltins3(){ BUILTINS['jobs']=function(args,sess,io){ args=args.map(xArgText);
  var longFmt=args.indexOf('-l')>=0; var pidOnly=args.indexOf('-p')>=0;
  var specs=args.filter(function(a){return a[0]==='%';}); var list=specs.length
   ?specs.map(function(s){return xFindJob(sess,s);}).filter(Boolean)
   :sess.jobs.slice(); var code=0; list.forEach(function(job,idx){ if(pidOnly){io.write(job.pid+'\n');return;}
   var marker=idx===list.length-1?'+':idx===list.length-2?'-':' '; var status=job.done
    ?(job.code===0?'Done':'Exit '+job.code)
    :'Running'; io.write('['+job.id+']'+marker+' '+
    (longFmt?job.pid+' ':'')+status+'\t'+job.cmd+
    (job.done?'\n':' &\n')); }); sess.jobs=sess.jobs.filter(function(j){return!j.done;}); return code; };
 BUILTINS['fg']=async function(args,sess,io){ args=args.map(xArgText); var job=xFindJob(sess,args[0]); if(!job){
   io.writeErr(xErrPrefix(sess)+'fg: '+(args[0]||'current')+': no such job\n'); return 1; }
  io.write(job.cmd+'\n'); var code=await job.promise; sess.jobs=sess.jobs.filter(function(j){return j!==job;});
  return code; }; BUILTINS['bg']=function(args,sess,io){ args=args.map(xArgText);
  var job=xFindJob(sess,args[0]); if(!job){
   io.writeErr(xErrPrefix(sess)+'bg: '+(args[0]||'current')+': no such job\n'); return 1; }
  io.write('['+job.id+']+ '+job.cmd+' &\n'); return 0; }; BUILTINS['wait']=async function(args,sess,io){
  args=args.map(xArgText); var nextOnly=args.indexOf('-n')>=0;
  var specs=args.filter(function(a){return a[0]!=='-';}); if(!specs.length){ if(nextOnly&&sess.jobs.length){
    var first=await Promise.race(sess.jobs.map(function(j){return j.promise;}));
    sess.jobs=sess.jobs.filter(function(j){return!j.done;}); return first; } var jobs=sess.jobs.slice();
   for(var i=0;i<jobs.length;i++)await jobs[i].promise; sess.jobs=sess.jobs.filter(function(j){return!j.done;});
   return 0; } var code=0; for(var si=0;si<specs.length;si++){ var job=xFindJob(sess,specs[si]); if(!job){
    io.writeErr(xErrPrefix(sess)+'wait: '+specs[si]+': no such job\n'); code=127; continue; }
   code=await job.promise; sess.jobs=sess.jobs.filter(function(j){return j!==job;}); } return code; };
 BUILTINS['disown']=function(args,sess,io){ args=args.map(xArgText);
  if(args.indexOf('-a')>=0){sess.jobs=[];return 0;} var specs=args.filter(function(a){return a[0]==='%';});
  if(!specs.length)specs=['%%']; var code=0; specs.forEach(function(spec){ var job=xFindJob(sess,spec);
   if(!job){code=1;return;} sess.jobs=sess.jobs.filter(function(j){return j!==job;}); }); return code; };
 BUILTINS['kill']=async function(args,sess,io){ args=args.map(xArgText);
  var sigNums={HUP:1,INT:2,QUIT:3,ILL:4,ABRT:6,FPE:8, KILL:9,SEGV:11,PIPE:13,ALRM:14,TERM:15,CHLD:17,
   CONT:18,STOP:19,TSTP:20,WINCH:28}; if(args.indexOf('-l')>=0){
   var plain=args.filter(function(a){return a!=='-l';}); if(plain.length&&/^[0-9]+$/.test(plain[0])){
    var num=parseInt(plain[0],10); var name=Object.keys(sigNums).filter(function(k){
     return sigNums[k]===num||128+sigNums[k]===num; })[0]; io.write((name||String(num))+'\n'); return name?0:1;
   } io.write(Object.keys(sigNums).map(function(k){ return sigNums[k]+') SIG'+k; }).join('\t')+'\n'); return 0;
  } var sig='TERM',targets=[],i=0; while(i<args.length){ var a=args[i];
   if(a==='-s'){sig=String(args[++i]||'TERM').toUpperCase().replace(/^SIG/,'');}
   else if(/^-[A-Za-z]+$/.test(a)&&sigNums[a.slice(1).toUpperCase().replace(/^SIG/,'')]){
    sig=a.slice(1).toUpperCase().replace(/^SIG/,''); } else if(/^-[0-9]+$/.test(a)){
    var n=parseInt(a.slice(1),10);
    sig=Object.keys(sigNums).filter(function(k){return sigNums[k]===n;})[0]||'TERM'; } else targets.push(a);
   i++; } if(!targets.length){ io.writeErr('kill: usage: kill [-s sigspec] pid | jobspec\n'); return 2; }
  var code=0; for(var ti=0;ti<targets.length;ti++){ var target=targets[ti]; var job=xFindJob(sess,target);
   if(job&&!job.done){ job.killed=128+(sigNums[sig]||15); if(job.sess&&job.sess.traps[sig]){
     try {await xRunShellInner(job.sess.traps[sig],job.sess,io);}
     catch(e){} } continue; } if(/^[0-9]+$/.test(target)&&parseInt(target,10)===sess.pid){ if(sess.traps[sig]){
     await xRunShellInner(sess.traps[sig],sess,io); } continue; }
   io.writeErr(xErrPrefix(sess)+'kill: '+target+': no such process\n'); code=1; } return code; };
 BUILTINS['type']=function(args,sess,io){ args=args.map(xArgText);
  var all=false,typeOnly=false,pathOnly=false,noFunc=false; var names=[]; args.forEach(function(a){
   if(/^-[atpPf]+$/.test(a)){ if(a.indexOf('a')>=0)all=true; if(a.indexOf('t')>=0)typeOnly=true;
    if(a.indexOf('p')>=0||a.indexOf('P')>=0)pathOnly=true; if(a.indexOf('f')>=0)noFunc=true;
   } else names.push(a); }); var keywords=['if','then','else','elif','fi','case','esac','for',
   'select','while','until','do','done','{','}','!','[[',']]','function', 'time','in','coproc']; var code=0;
  names.forEach(function(name){ var found=[]; if(sess.aliases[name]!=null){ found.push({kind:'alias',
     text:name+' is aliased to `'+sess.aliases[name]+'\''}); } if(keywords.indexOf(name)>=0){
    found.push({kind:'keyword',text:name+' is a shell keyword'}); } if(!noFunc&&sess.functions[name]){
    var def=sess.functions[name]; found.push({kind:'function', text:name+' is a function\n'+name+' () \n'+
      (def&&def.bodyText?def.bodyText:'{ :; }')}); } if(BUILTINS[name]&&!sess.disabledBuiltins[name]){
    found.push({kind:'builtin',text:name+' is a shell builtin'}); } var ext=name.indexOf('/')>=0
    ?(vfsStat(normPath(name,sess.cwd))?normPath(name,sess.cwd):null)
    :(xFindExternal(name,sess,false).path||
     (PROGRAMS[name]
      ?(SBIN_PROGRAMS.indexOf(name)>=0?'/sbin/':'/bin/')+name
      :null)); if(ext)found.push({kind:'file',text:name+' is '+ext,path:ext}); if(!found.length){
    if(!typeOnly&&!pathOnly){ io.writeErr(xErrPrefix(sess)+'type: '+name+': not found\n'); } code=1; return; }
   var chosen=all?found:[found[0]]; if(pathOnly){
    var fileEntry=found.filter(function(f){return f.kind==='file';})[0];
    if(fileEntry)io.write(fileEntry.path+'\n');
    else code=1; return; } chosen.forEach(function(f){ io.write((typeOnly?f.kind:f.text)+'\n'); }); });
  return code; }; BUILTINS['command']=async function(args,sess,io,ctx){ args=args.map(xArgText);
  var mode=null,defaultPath=false,i=0; while(i<args.length&&/^-[vVp]+$/.test(args[i])){
   if(args[i].indexOf('v')>=0)mode='v'; if(args[i].indexOf('V')>=0)mode='V';
   if(args[i].indexOf('p')>=0)defaultPath=true; i++; } var rest=args.slice(i); if(mode){ var code=0;
   rest.forEach(function(name){ if(mode==='V'){ var rc=BUILTINS['type']([name],sess,io); if(rc)code=rc; return;
    } if(sess.aliases[name]!=null){ io.write('alias '+name+'='+xQuote(sess.aliases[name])+'\n');
    } else if(sess.functions[name]||BUILTINS[name]){ io.write(name+'\n'); } else {
     var ext=xFindExternal(name,sess,defaultPath).path||
      (PROGRAMS[name]
       ?(SBIN_PROGRAMS.indexOf(name)>=0?'/sbin/':'/bin/')+name
       :null); if(ext)io.write(ext+'\n');
     else code=1; } }); return code; } if(!rest.length)return 0;
  return xRunCommand(rest[0],rest.slice(1),sess,io, {noErrExit:ctx&&ctx.noErrExit,bypassFunctions:true,
    defaultPath:defaultPath},null); }; BUILTINS['builtin']=async function(args,sess,io,ctx){
  args=args.map(xArgText); if(!args.length)return 0; if(!BUILTINS[args[0]]){
   io.writeErr(xErrPrefix(sess)+'builtin: '+args[0]+': not a shell builtin\n'); return 1; }
  return xRunCommand(args[0],args.slice(1),sess,io, {noErrExit:ctx&&ctx.noErrExit,bypassFunctions:true},null);
 }; BUILTINS['which']=function(args,sess,io){ args=args.map(xArgText); var all=args.indexOf('-a')>=0;
  var code=0; args.filter(function(a){return a[0]!=='-';}).forEach(function(name){
   var ext=xFindExternal(name,sess,false).path||
    (PROGRAMS[name]
     ?(SBIN_PROGRAMS.indexOf(name)>=0?'/sbin/':'/bin/')+name
     :null); if(ext)io.write(ext+'\n');
   else code=1; }); return code; }; BUILTINS['hash']=function(args,sess,io){ args=args.map(xArgText);
  if(args.indexOf('-r')>=0){sess.hash={};return 0;} var plain=args.filter(function(a){return a[0]!=='-';});
  if(!plain.length){ var keys=Object.keys(sess.hash); if(!keys.length){
    io.writeErr(xErrPrefix(sess)+'hash: hash table empty\n'); return 1; } io.write('hits\tcommand\n');
   keys.sort().forEach(function(k){ io.write(String(sess.hash[k].hits).padStart(4)+'\t'+sess.hash[k].path+'\n');
   }); return 0; } var code=0; plain.forEach(function(name){ var ext=xFindExternal(name,sess,false).path||
    (PROGRAMS[name]
     ?(SBIN_PROGRAMS.indexOf(name)>=0?'/sbin/':'/bin/')+name
     :null); if(ext)sess.hash[name]={path:ext,hits:0};
   else { io.writeErr(xErrPrefix(sess)+'hash: '+name+': not found\n'); code=1; } }); return code; };
 BUILTINS['env']=async function(args,sess,io,ctx){ args=args.map(xArgText); var i=0,extra={};
  while(i<args.length){ if(args[i]==='-i'){i++;continue;} if(args[i]==='-u'){i+=2;continue;}
   var assign=xParseAssignment(args[i]); if(assign){
    extra[assign.name]=await xExpandAssignValue(assign.value,sess,io); i++;continue; } break; }
  if(i>=args.length){ var vars={}; Object.keys(sess.vars).forEach(function(k){
    if(sess.exported[k])vars[k]=sess.vars[k]; }); Object.keys(extra).forEach(function(k){vars[k]=extra[k];});
   Object.keys(vars).sort().forEach(function(k){ io.write(k+'='+vars[k]+'\n'); }); return 0; } var saved={};
  Object.keys(extra).forEach(function(k){ saved[k]=sess.vars[k]; sess.vars[k]=extra[k]; sess.exported[k]=true;
  }); try { return await xRunCommand(args[i],args.slice(i+1),sess,io,ctx||{},null); } finally {
   Object.keys(saved).forEach(function(k){ if(saved[k]==null)delete sess.vars[k];
    else sess.vars[k]=saved[k]; }); } }; BUILTINS['printenv']=function(args,sess,io){ args=args.map(xArgText);
  if(!args.length)return BUILTINS['env']([],sess,io,{}); var v=xGetVar(sess,args[0],io); if(v==null)return 1;
  io.write(v+'\n'); return 0; }; BUILTINS['time']=async function(args,sess,io,ctx){ args=args.map(xArgText);
  if(!args.length){ io.write('0m0.000s 0m0.000s\n0m0.000s 0m0.000s\n'); return 0; } var start=Date.now();
  var code=await xRunCommand(args[0],args.slice(1),sess,io,ctx||{},null); var secs=(Date.now()-start)/1000;
  io.writeErr('\nreal\t'+secs.toFixed(3)+'s\nuser\t0.000s\nsys\t0.000s\n'); return code; }; }
/* ---------------- bash / sh programs ---------------- */
async function xShellProgram(bashMode,args,sess,io){ args=args.map(xArgText);
 var child=xChildSess(sess,bashMode); child.pid=nextPid++; child.ppid=sess.pid||2;
 var login=false,interactive=false,norc=false,rcfile=null; var cmdString=null,cmdName=null,cmdArgs=[];
 var scriptFile=null,scriptArgs=[]; var readStdin=false; var i=0; while(i<args.length){ var a=args[i];
  if(a==='--'){i++;break;} if(a==='--login'||a==='-l'){login=true;i++;continue;}
  if(a==='--norc'){norc=true;i++;continue;} if(a==='--posix'){child.posixMode=true;i++;continue;}
  if(a==='--rcfile'||a==='--init-file'){rcfile=args[++i];i++;continue;} if(a==='--help'){
   io.write((bashMode?'GNU bash, version 5.2.0(1)-mouse':'sh (mousekernel)')+
    '\nUsage:\t'+(bashMode?'bash':'sh')+
    ' [options] [command_string | file]\n'); return 0; } if(a==='--version'){ io.write(bashMode
    ?'GNU bash, version 5.2.0(1)-mouse (js-mousekernel)\n'
    :'sh (mousekernel enterprise)\n'); return 0; } if(/^[-+][a-zA-Z]+$/.test(a)){ var on=a[0]==='-';
   var letters=a.slice(1); var consumedNext=false; for(var li=0;li<letters.length;li++){ var ch=letters[li];
    if(ch==='c'){ cmdString=args[i+1]==null?'':args[i+1]; cmdName=args[i+2]||null; cmdArgs=args.slice(i+3);
     i=args.length; consumedNext=true; break; } if(ch==='s')readStdin=true;
    else if(ch==='i')interactive=true;
    else if(ch==='l')login=true;
    else if(ch==='o'){ var optName=letters.slice(li+1)||args[i+1]; if(optName)xSetOption(child,optName,on);
     if(!letters.slice(li+1))consumedNext=true; break; } else if(ch==='O'){
     var shoptName=letters.slice(li+1)||args[i+1]; if(shoptName)child.shopt[shoptName]=on;
     if(!letters.slice(li+1))consumedNext=true; break; } else {
     var map={e:'e',u:'u',x:'x',f:'noglob',C:'noclobber', a:'allexport',v:'verbose',m:'monitor',h:'hashall',
      B:'braceexpand',H:'histexpand'}; if(map[ch]){ if(map[ch]==='histexpand')child.histExpand=on;
      else child.setOpts[map[ch]]=on; } } } i+=consumedNext&&cmdString==null?2:1; if(cmdString!=null)break;
   continue; } break; } if(cmdString==null&&i<args.length){ scriptFile=args[i]; scriptArgs=args.slice(i+1); }
 async function sourceIfExists(path){ var data=path?vfsRead(path,child.cwd):null; if(data==null)return;
  try {await xRunShellInner(dec(data),child,io);}
  catch(e){ if(e instanceof FlowSignal&&e.type==='exit')throw e; } } try { if(login){
   await sourceIfExists('/etc/profile'); var home=child.vars.HOME||'/'; if(bashMode){
    var candidates=[home+'/.bash_profile',home+'/.bash_login', home+'/.profile'];
    for(var ci=0;ci<candidates.length;ci++){ if(vfsStat(normPath(candidates[ci],'/'))){
      await sourceIfExists(candidates[ci]); break; } } } else { await sourceIfExists(home+'/.profile'); } }
  if(cmdString!=null){ child._expansionFatal=true; child.zero=cmdName||(bashMode?'bash':'sh');
   child.positional=cmdArgs; return await xRunScriptText(cmdString,child,io,child.zero); } if(scriptFile!=null){
   var p=normPath(scriptFile,sess.cwd); var st=vfsStat(p); if(!st){
    io.writeErr(xShellName(child)+': '+scriptFile+
     ': No such file or directory\n'); return 127; } if(st.type==='dir'){
    io.writeErr(xShellName(child)+': '+scriptFile+': Is a directory\n'); return 126; } var data=vfsRead(p);
   if(data==null)return 127; child.zero=scriptFile; child.positional=scriptArgs;
   var envFile=bashMode?child.vars.BASH_ENV:child.vars.ENV;
   if(envFile&&!interactive)await sourceIfExists(envFile);
   return await xRunScriptText(dec(data),child,io,scriptFile); } var stdinText=io.stdin||'';
  if(readStdin||stdinText||io._piped){ child.zero=bashMode?'bash':'sh'; child.positional=scriptArgs;
   if(io._in)io._in.pos=io._in.data.length; return await xRunScriptText(stdinText,child,io,child.zero); }
  if(io.tty||interactive){ child.zero=bashMode?'bash':'sh'; if(!norc&&bashMode){
    await sourceIfExists(rcfile||((child.vars.HOME||'/')+'/.bashrc')); } else if(rcfile){
    await sourceIfExists(rcfile); } if(!io.readLine){ io.write((bashMode?'GNU bash, version 5.2.0(1)-mouse'
             :'sh (mousekernel enterprise)')+'\n'); return 0; } var code=0,pending=''; while(true){
    if(child.vars.PROMPT_COMMAND){ try {await xRunShellInner(child.vars.PROMPT_COMMAND,child,io);}
     catch(e){if(e instanceof FlowSignal&&e.type==='exit')break;} } var prompt=pending
     ?xExpandPrompt(child.vars.PS2||'> ',child,io)
     :xExpandPrompt(child.vars.PS1||'\\s-\\v\\$ ',child,io); var line=await io.readLine(prompt);
    if(line==null){io.writeErr('exit\n');break;} var src=pending?pending+'\n'+line:String(line);
    if(!isComplete(src)){pending=src;continue;} pending=''; try { code=await runShell(src,child,io);
    } catch(e2){ if(e2 instanceof FlowSignal&&e2.type==='exit'){ code=e2.code; break; } throw e2; }
    if(child.exited)break; } return code; } io.write((bashMode?'GNU bash, version 5.2.0(1)-mouse'
           :'Dope Shell (mousekernel) — type `help`')+'\n'); return 0; } catch(e){
  if(e instanceof FlowSignal&&e.type==='exit')return e.code; throw e; } }
/* ---------------- runShell / isComplete ---------------- */
async function xRunShellInner(src,sess,io){ sess=xInitSess(sess); io=xNormalizeIo(io,sess); sess._runDepth++;
 try { if(sess.setOpts.verbose)io.writeErr(String(src)+'\n'); var list=xParse(String(src));
  var code=await xExecList(list,sess,io,{noErrExit:false}); sess.lastCode=code; return code; } finally {
  sess._runDepth--; } } async function runShell(src,sess,io){ sess=xInitSess(sess||session||{});
 io=xNormalizeIo(io||{stdin:'',tty:false, write:function(){},writeErr:function(){}},sess);
 var topLevel=sess._runDepth===0; var text=String(src==null?'':src);
 if(topLevel&&(io.tty||sess.histExpand)&&text.trim()){ text=xHistoryExpand(text,sess);
  var histControl=sess.vars.HISTCONTROL||'';
  var skipHist=(histControl.indexOf('ignorespace')>=0&&/^\s/.test(text))||
   (histControl.indexOf('ignoredups')>=0&&
    sess.history[sess.history.length-1]===text); if(!skipHist){ sess.history.push(text);
   var histSize=parseInt(sess.vars.HISTSIZE||'500',10); if(histSize>0&&sess.history.length>histSize){
    sess.history=sess.history.slice(-histSize); } } } var code; try { code=await xRunShellInner(text,sess,io);
 } catch(e){ if(e instanceof FlowSignal&&e.type==='exit'){ if(!topLevel)throw e; code=e.code;
  } else if(e instanceof FlowSignal){ if(!topLevel)throw e;
   io.writeErr(xErrPrefix(sess)+e.type+': not in a loop or function\n'); code=1; } else if(e&&e.isShxSyntax){
   io.writeErr(xErrPrefix(sess)+e.message+'\n'); code=2; } else if(e&&e.isShxError){
   if(!e.printed)io.writeErr(e.message+'\n'); code=e.code; } else throw e; } sess.lastCode=code;
 if(topLevel&&sess.traps.EXIT&&(!io.tty||sess.exited)&&
   !sess._exitTrapRan){ var trapCmd=sess.traps.EXIT; delete sess.traps.EXIT; sess._exitTrapRan=true; try {
   await xRunShellInner(trapCmd,sess,io); } catch(e){ if(e instanceof FlowSignal&&e.type==='exit')code=e.code;
   else if(e&&e.isShxError&&!e.printed)io.writeErr(e.message+'\n');
   else if(e&&e.isShxSyntax)io.writeErr(xErrPrefix(sess)+e.message+'\n'); } finally { sess._exitTrapRan=false; }
  sess.lastCode=code; } return code; } function isComplete(src){ var text=String(src==null?'':src);
 if(!text.trim())return true; var trimmed=text.replace(/[ \t]+$/,''); var backslashes=0;
 for(var i=trimmed.length-1;i>=0&&trimmed[i]==='\\';i--)backslashes++; if(backslashes%2===1)return false; try {
  xParse(text); return true; } catch(e){ if(e&&e.isShxSyntax)return!e.incomplete; return true; } }
/* ---------------- install ---------------- */
xInstallBuiltins(); xInstallBuiltins2(); xInstallBuiltins3(); PROGRAMS['bash']=function(args,sess,io){
 return xShellProgram(true,args,sess,io); }; PROGRAMS['sh']=function(args,sess,io){
 return xShellProgram(false,args,sess,io); }; if(typeof HELP_TEXT==='string'&&
  HELP_TEXT.indexOf('enterprise shell')<0){ HELP_TEXT=HELP_TEXT+
  '\nenterprise shell: bash-compatible pipes, functions, arrays,\n'+
  '[[ ]], (( )), heredocs, process substitution, jobs, traps,\n'+
  'getopts, brace/glob expansion. `bash` and `sh` are available.\n'+
  '#!/bin/js commands are disabled in enterprise CSP mode.\n'; }

/* ------------------------------------------------------------------ */
/* Boot, tty, page API (Unionx-compatible names)                      */
/* ------------------------------------------------------------------ */
function bootLog() {
  var st = ensurePartState();
  return '[    0.000000] ' + KERNEL_VERSION + '\n' +
    '[    0.000000] Machine model: MouseKernel enterprise (JavaScript runtime, not ARM64)\n' +
    '[    0.000000] Memory: ' + (RAM_BYTES / MiB) + ' MiB\n' +
    '[    0.000000] CPU: 1 virtual CPU\n' +
    '[    0.000000] GICv3-equivalent interrupt controller, timer at 100 Hz\n' +
    '[    0.000000] serial: PL011-equivalent console on ttyAMA0 (115200)\n' +
    '[    0.000000] simple-framebuffer: ' + SCREEN_W + 'x' + SCREEN_H + '\n' +
    '[    0.000000] enterprise: LUKS-style encrypted volume, login required\n' +
    '[    0.000000] block: /dev/vda ' + st.diskMiB + ' MiB, root /dev/vda1 ' +
      st.vfsSizeMiB + ' MiB (vfs expand grows it)\n' +
    '[    0.000000] root: ' + ROOT_MODE +
      (ROOT_MODE === 'persistent'
        ? ' (VFS restored from IndexedDB; /tmp, /proc, /dev regenerated)\n'
        : ' (initramfs-like; root resets every boot)\n') +
    '[    0.000000] Kernel command line: ' + CMDLINE + '\n' +
    '[    0.010000] Run /init as init process\n';
}

function Terminal(container) {
  this.scrollback = '';
  this.input = '';
  this.history = [];
  this.historyIdx = -1;
  this.multiline = '';
  this.busy = false;
  this.waiters = [];
  this.keyQueue = [];
  var doc = document;
  this.el = doc.createElement('div');
  this.el.className = 'mousekernel-tty';
  if (this.el.dataset) {
    this.el.dataset.width = String(SCREEN_W);
    this.el.dataset.height = String(SCREEN_H);
  } else if (this.el.setAttribute) {
    this.el.setAttribute('data-width', String(SCREEN_W));
    this.el.setAttribute('data-height', String(SCREEN_H));
  }
  var style = this.el.style;
  style.position = 'relative';
  style.width = SCREEN_W + 'px';
  style.height = SCREEN_H + 'px';
  style.maxWidth = '100%';
  style.background = '#000';
  style.color = '#e6e6e6';
  style.fontFamily = 'ui-monospace, Menlo, Consolas, monospace';
  style.fontSize = '16px';
  style.overflow = 'hidden';
  this.pre = doc.createElement('pre');
  this.pre.style.margin = '0';
  this.pre.style.padding = '12px';
  this.pre.style.whiteSpace = 'pre-wrap';
  this.pre.style.wordBreak = 'break-all';
  this.pre.style.height = '100%';
  this.pre.style.overflowY = 'auto';
  this.pre.style.boxSizing = 'border-box';
  this.canvas = doc.createElement('canvas');
  this.canvas.width = SCREEN_W;
  this.canvas.height = SCREEN_H;
  this.canvas.style.position = 'absolute';
  this.canvas.style.left = '0';
  this.canvas.style.top = '0';
  this.canvas.style.width = '100%';
  this.canvas.style.height = '100%';
  this.canvas.style.display = 'none';
  this.el.appendChild(this.pre);
  this.el.appendChild(this.canvas);
  (container || doc.body).appendChild(this.el);
  var self = this;
  doc.addEventListener('keydown', function (ev) { self.onKey(ev); });
  if (doc.addEventListener) {
    doc.addEventListener('paste', function (ev) {
      if (self.busy) return;
      var text = ev.clipboardData && ev.clipboardData.getData('text/plain');
      if (text) { self.input += text.replace(/\n/g, ' '); self.render(); }
    });
    doc.addEventListener('dragover', function (ev) { ev.preventDefault(); });
    doc.addEventListener('drop', function (ev) {
      ev.preventDefault();
      if (ev.dataTransfer && ev.dataTransfer.files) {
        Unionx.upload(ev.dataTransfer.files).then(function (names) {
          self.write('\n[dropped: ' + names.join(', ') +
            ' — type `get` to copy here]\n');
          self.render();
        });
      }
    });
  }
  this.render();
}
Terminal.prototype.prompt = function () {
  return this.multiline ? '> ' : 'root@mousekernel-enterprise:' + (session ? session.cwd : '/') + ' # ';
};
Terminal.prototype.render = function () {
  this.pre.textContent = this.scrollback +
    (this.busy ? '' : this.prompt() + this.input);
  if (this.pre.scrollTop !== undefined) this.pre.scrollTop = 1e9;
};
Terminal.prototype.write = function (s) {
  this.scrollback += String(s);
  if (this.scrollback.length > 262144) {
    this.scrollback = this.scrollback.slice(-131072);
  }
  this.render();
};
Terminal.prototype.clear = function () {
  this.scrollback = '';
  this.render();
};
Terminal.prototype.showCanvas = function (show) {
  this.canvas.style.display = show ? 'block' : 'none';
  if (!show) this.render();
};
Terminal.prototype.readKey = function (timeoutMs) {
  var self = this;
  if (this.keyQueue.length) return Promise.resolve(this.keyQueue.shift());
  return new Promise(function (resolve) {
    var waiter = { resolve: resolve, timer: null };
    if (timeoutMs) {
      waiter.timer = setTimeout(function () {
        self.waiters = self.waiters.filter(function (w) { return w !== waiter; });
        resolve(null);
      }, timeoutMs);
    }
    self.waiters.push(waiter);
  });
};
Terminal.prototype.onKey = function (ev) {
  var key = ev.key;
  if (this.busy || this.waiters.length) {
    if (ev.preventDefault) ev.preventDefault();
    var value = key;
    if (ev.ctrlKey && key && key.length === 1) {
      value = String.fromCharCode(key.toUpperCase().charCodeAt(0) - 64);
    }
    var waiter = this.waiters.shift();
    if (waiter) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(value);
    } else this.keyQueue.push(value);
    return;
  }
  if (ev.ctrlKey && (key === 'c' || key === 'C')) {
    this.write(this.prompt() + this.input + '^C\n');
    this.input = ''; this.multiline = '';
    this.render();
    return;
  }
  if (ev.ctrlKey && (key === 'l' || key === 'L')) { this.clear(); return; }
  if (key === 'Enter') {
    if (ev.preventDefault) ev.preventDefault();
    var line = this.input;
    this.write(this.prompt() + line + '\n');
    this.input = '';
    if (line.trim()) { this.history.push(line); this.historyIdx = this.history.length; }
    var src = this.multiline ? this.multiline + '\n' + line : line;
    if (!isComplete(src)) { this.multiline = src; this.render(); return; }
    this.multiline = '';
    this.runLine(src);
    return;
  }
  if (key === 'Backspace') {
    this.input = this.input.slice(0, -1);
    if (ev.preventDefault) ev.preventDefault();
    this.render();
    return;
  }
  if (key === 'ArrowUp') {
    if (this.historyIdx > 0) this.input = this.history[--this.historyIdx] || '';
    if (ev.preventDefault) ev.preventDefault();
    this.render();
    return;
  }
  if (key === 'ArrowDown') {
    if (this.historyIdx < this.history.length) {
      this.historyIdx++;
      this.input = this.history[this.historyIdx] || '';
    }
    if (ev.preventDefault) ev.preventDefault();
    this.render();
    return;
  }
  if (key && key.length === 1 && !ev.ctrlKey && !ev.metaKey) {
    this.input += key;
    this.render();
  }
};
Terminal.prototype.runLine = async function (src) {
  this.busy = true;
  this.render();
  var self = this;
  var io = {
    stdin: '', tty: true,
    write: function (s) { self.write(s); },
    writeErr: function (s) { self.write(s); },
    readKey: function (t) { return self.readKey(t); },
    term: self
  };
  try {
    session.lastCode = await runShell(src, session, io);
  } catch (e) {
    if (!(e instanceof FlowSignal)) {
      this.write('sh: ' + (e && e.message ? e.message : e) + '\n');
    }
  }
  if (session.exited) {
    this.write('[shell exited — rebooting]\n');
    await reboot();
    return;
  }
  this.busy = false;
  this.render();
};

function boot() {
  ensurePartState();
  buildRoot();
  overlayRootSnapshot();       /* persistent mode only; no-op if volatile */
  refreshSystemFiles();        /* system programs to current version */
  syncBlockDevices();
  session = newSession();
  if (terminal) {
    terminal.clear();
    terminal.write(bootLog());
    terminal.write(MOTD);
    terminal.busy = false;
    terminal.input = '';
    terminal.multiline = '';
    terminal.render();
  }
}
async function reboot() {
  await flushRoot();           /* persistent root survives; volatile no-op */
  boot();
  return true;
}

var readyResolve = null;
var readyPromise = new Promise(function (resolve) { readyResolve = resolve; });
var initPromise = null;
function start(mode, container) {
  if (mode) MODE = mode;
  if (initPromise) {
    if (MODE === 'tty' && !terminal && typeof document !== 'undefined') {
      return initPromise.then(function () {
        terminal = new Terminal(container);
        boot();
        return Unionx;
      });
    }
    return initPromise;
  }
  initPromise = (async function () {
    idb = await idbOpen();
    await idbLoad();
    await loadPartState();
    await loadRootSnapshot();
    if (MODE === 'tty' && typeof document !== 'undefined' && document.body) {
      terminal = new Terminal(container);
    }
    boot();
    started = true;
    readyResolve(Unionx);
    return Unionx;
  })();
  return initPromise;
}

async function execCapture(cmd, opts) {
  await start(MODE === 'manual' ? 'headless' : MODE);
  entCheckTimeout();
  if (ENT.locked && !(opts && opts.allowLocked)) {
    return { stdout: '', code: 1, ok: false, stderr:
      'mousekernel-enterprise: locked (login required; ' +
      (ENT.setupDone ? 'call Unionx.unlock(password))'
                     : 'call Unionx.setup({username,password}))') + '\n' };
  }
  entTouch();
  opts = opts || {};
  var stdout = '', stderr = '';
  var io = {
    stdin: opts.stdin || '', tty: false,
    write: function (s) { stdout += s; },
    writeErr: function (s) { stderr += s; }
  };
  var code;
  try {
    code = await runShell(String(cmd), session, io);
  } catch (e) {
    if (e instanceof FlowSignal) code = e.code || 0;
    else { stderr += 'sh: ' + (e && e.message ? e.message : e) + '\n'; code = 1; }
  }
  session.lastCode = code;
  if (session.exited) session.exited = false;
  return { stdout: stdout, stderr: stderr, code: code, ok: code === 0 };
}

/* ---- Serial console (ttyAMA0) for Mouse Bootloader ---- */
var serialListeners = [];
function emitSerial(text, stream) {
  serialListeners.slice().forEach(function (cb) {
    try { cb(text, stream); } catch (e) { /* listener errors are theirs */ }
  });
}
async function serialExec(command) {
  var result = await execCapture(String(command));
  if (result.stdout) emitSerial(result.stdout, 'stdout');
  if (result.stderr) emitSerial(result.stderr, 'stderr');
  return { stdout: result.stdout, stderr: result.stderr, code: result.code };
}
var serial = {
  device: '/dev/ttyAMA0',
  baudRate: 115200,
  exec: serialExec,
  write: serialExec,           /* alias: write a command line */
  onData: function (cb) {
    serialListeners.push(cb);
    return function () {
      serialListeners = serialListeners.filter(function (x) { return x !== cb; });
    };
  }
};
if (typeof global.addEventListener === 'function') {
  try {
    global.addEventListener('message', function (event) {
      var data = event && event.data;
      if (!data || data.type !== 'mouse-serial' ||
          typeof data.command !== 'string') return;
      /* Same-origin only, where the origin is knowable. file:// pages
       * report origin 'null' and are allowed (local bootloader use). */
      var myOrigin = (global.location && global.location.origin) || null;
      if (event.origin && myOrigin && myOrigin !== 'null' &&
          event.origin !== myOrigin) return;
      serialExec(data.command).then(function (r) {
        var reply = { type: 'mouse-serial-result', id: data.id,
                      stdout: r.stdout, stderr: r.stderr, code: r.code };
        try {
          if (event.source && event.source.postMessage) {
            event.source.postMessage(reply, event.origin || '*');
          }
        } catch (e) { /* reply is best-effort */ }
      });
    });
  } catch (e) { /* no message channel here */ }
}

/* ===== enterprise core fragment ===== */
/* ================================================================== */
/* MouseKernel 7.4 enterprise core: users, LUKS-style volume         */
/* encryption, fscrypt-style directory encryption, audit, quota,     */
/* session lock. WebCrypto only: AES-GCM-256 + PBKDF2-HMAC-SHA256.   */
/* Not byte-compatible with real LUKS/fscrypt formats.               */
/* ================================================================== */
var ENT_CFG = (function () {
  var e = (config && config.enterprise) || {};
  return {
    requireEncryption: e.requireEncryption !== false,
    sessionTimeoutSec: e.sessionTimeoutSec == null ? 900 : +e.sessionTimeoutSec,
    passwordMinLength: e.passwordMinLength == null ? 12 : +e.passwordMinLength,
    pbkdf2Iterations: e.pbkdf2Iterations == null ? 600000 : +e.pbkdf2Iterations,
    quotaBytes: e.quotaBytes == null ? 0 : +e.quotaBytes,
    lockoutBaseMs: e.lockoutBaseMs == null ? 1000 : +e.lockoutBaseMs,
    hostname: e.hostname || 'mousekernel'
  };
})();
var ENT = {
  locked: true, setupDone: false, header: null, masterRaw: null,
  masterKey: null, user: null, failed: 0, lockUntil: 0,
  lastActivity: Date.now(), bypass: 0, generation: 0, stateSlot: null,
  fscryptBlobs: {}, dirKeys: {}, ttyStage: null, ttyUser: '',
  ttyPass1: '', recoveryShown: null, plainState: false
};
var USERS = [];   /* {name,uid,gid,home,shell,groups:[],pass:{salt,hash,iterations}} */
var GROUPS = [
  { name: 'root', gid: 0 }, { name: 'sudo', gid: 27 },
  { name: 'users', gid: 100 }, { name: 'adm', gid: 4 }
];
var AUDIT = [];
var AUDIT_LOG = AUDIT;   /* {ts,user,event,detail} */
var LASTLOG = {}; /* user -> {ts,tty} */
var FSCRYPT = { policies: {} }; /* dir -> {id,wrapped:{iv,data},locked,created} */

function entNow() { return new Date().toISOString(); }
function audit(event, detail) {
  AUDIT.push({ ts: entNow(), user: ENT.user ? ENT.user.name : '-',
               event: event, detail: String(detail || '') });
  if (AUDIT.length > 1000) AUDIT = AUDIT.slice(-1000);
  entRefreshAuditLog();
}
function entRefreshAuditLog() {
  var n = vfs.get('/var/log/audit.log');
  if (!n) return;
  n.content = AUDIT.map(function (a) {
    return a.ts + ' user=' + a.user + ' event=' + a.event +
      (a.detail ? ' ' + a.detail : '');
  }).join('\n') + (AUDIT.length ? '\n' : '');
}
function entTouch() { ENT.lastActivity = Date.now(); }
function entCheckTimeout() {
  if (!ENT.locked && ENT_CFG.sessionTimeoutSec > 0 &&
      Date.now() - ENT.lastActivity > ENT_CFG.sessionTimeoutSec * 1000) {
    entLock('timeout');
    return true;
  }
  return false;
}
setInterval(function () { try { entCheckTimeout(); } catch (e) {} }, 5000);

/* ---- WebCrypto helpers ---- */
function entCrypto() {
  var c = (typeof crypto !== 'undefined' && crypto) ||
          (global.crypto) || null;
  if (!c || !c.subtle || !c.getRandomValues) {
    throw new Error('WebCrypto is not available (secure context required)');
  }
  return c;
}
function entRandom(n) {
  var b = new Uint8Array(n);
  entCrypto().getRandomValues(b);
  return b;
}
async function entDeriveKek(password, salt, iterations) {
  var c = entCrypto();
  var base = await c.subtle.importKey('raw', enc(password), 'PBKDF2', false,
    ['deriveKey']);
  return c.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function entAesEncrypt(key, plaintext, aad) {
  var c = entCrypto();
  var iv = entRandom(12);
  var params = { name: 'AES-GCM', iv: iv };
  if (aad) params.additionalData = enc(aad);
  var ct = await c.subtle.encrypt(params, key, plaintext);
  return { iv: bytesToB64(iv), data: bytesToB64(new Uint8Array(ct)) };
}
async function entAesDecrypt(key, blob, aad) {
  var c = entCrypto();
  var params = { name: 'AES-GCM', iv: b64ToBytes(blob.iv) };
  if (aad) params.additionalData = enc(aad);
  var pt = await c.subtle.decrypt(params, key, b64ToBytes(blob.data));
  return new Uint8Array(pt);
}
async function entImportMaster(raw) {
  return entCrypto().subtle.importKey('raw', raw, { name: 'AES-GCM' },
    false, ['encrypt', 'decrypt']);
}
async function entWrapWithPassword(password, masterRaw, iterations) {
  var salt = entRandom(16);
  var kek = await entDeriveKek(password, salt, iterations);
  var wrapped = await entAesEncrypt(kek, masterRaw, 'mousekernel-keyslot-v1');
  return { salt: bytesToB64(salt), iterations: iterations,
           iv: wrapped.iv, data: wrapped.data };
}
async function entUnwrapWithPassword(password, slot) {
  var kek = await entDeriveKek(password, b64ToBytes(slot.salt),
    slot.iterations);
  return entAesDecrypt(kek, slot, 'mousekernel-keyslot-v1');
}
async function entHashPassword(password, iterations) {
  var salt = entRandom(16);
  var c = entCrypto();
  var base = await c.subtle.importKey('raw', enc(password), 'PBKDF2', false,
    ['deriveBits']);
  var bits = await c.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
    base, 256);
  return { salt: bytesToB64(salt), iterations: iterations,
           hash: bytesToB64(new Uint8Array(bits)) };
}
async function entVerifyPassword(password, rec) {
  if (!rec) return false;
  var c = entCrypto();
  var base = await c.subtle.importKey('raw', enc(password), 'PBKDF2', false,
    ['deriveBits']);
  var bits = new Uint8Array(await c.subtle.deriveBits(
    { name: 'PBKDF2', salt: b64ToBytes(rec.salt),
      iterations: rec.iterations, hash: 'SHA-256' }, base, 256));
  var want = b64ToBytes(rec.hash);
  if (bits.length !== want.length) return false;
  var diff = 0;
  for (var i = 0; i < bits.length; i++) diff |= bits[i] ^ want[i];
  return diff === 0;
}
function entRecoveryKey() {
  var alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var bytes = entRandom(20), groups = [];
  for (var g = 0; g < 5; g++) {
    var s = '';
    for (var i = 0; i < 4; i++) s += alphabet[bytes[g * 4 + i] % alphabet.length];
    groups.push(s);
  }
  return groups.join('-');
}
function entNormalizeRecovery(k) {
  return String(k || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/* ---- enterprise IndexedDB meta (header + encrypted state slots) ---- */
function entMetaGet(key) { return idbMetaGet(key); }
function entMetaPut(key, value) { return idbMetaPut(key, value); }

/* Plaintext persistence from the base kernel is disabled: dropped
 * files, partition state and the root snapshot live only inside the
 * encrypted state blob. These overrides are hoisted function
 * declarations and therefore replace the base implementations. */
function idbLoad() { return Promise.resolve(); }
function loadPartState() { ensurePartState(); return Promise.resolve(); }
function savePartState() {
  ensurePartState();
  var n = vfs.get('/etc/vfs.conf');
  if (n) n.content = vfsConfText();
  scheduleRootSave();
}
function storeDropped(name, data) {
  var base = String(name).split('/').pop() || 'file';
  dropped.set(base, toBytes(data));
  scheduleRootSave();
  return base;
}
function idbPut() {}
function idbDelete() {}

/* ---- VFS snapshot inside the encrypted state ---- */
function entIsFscryptPath(p) {
  return Object.keys(FSCRYPT.policies).some(function (dir) {
    return p === dir || p.indexOf(dir + '/') === 0;
  });
}
function entSnapshotEntries() {
  var entries = [];
  Array.from(vfs.keys()).sort().forEach(function (p) {
    var n = vfs.get(p);
    if (!n || ['file', 'dir', 'link'].indexOf(n.type) < 0) return;
    if (isEphemeralPath(p) || isSystemPath(p)) return;
    if (p === '/var/log/audit.log') return;
    if (p === '/etc/passwd' || p === '/etc/group' || p === '/etc/shadow') return;
    if (entIsFscryptPath(p) &&
        Object.keys(FSCRYPT.policies).some(function (d) {
          return p.indexOf(d + '/') === 0;
        })) return; /* contents live in fscrypt blobs */
    var e = { path: p, type: n.type, mode: n.mode, uid: n.uid || 0,
              gid: n.gid || 0, mtime: n.mtime };
    if (n.type === 'file') {
      var bytes = toBytes(n.content);
      var text = dec(bytes);
      if (enc(text).length === bytes.length) e.content = text;
      else { e.content = bytesToB64(bytes); e.encoding = 'base64'; }
    }
    if (n.type === 'link') e.target = String(n.content || '');
    entries.push(e);
  });
  return entries;
}
async function entCollectFscryptBlobs() {
  var blobs = {};
  var dirs = Object.keys(FSCRYPT.policies);
  for (var d = 0; d < dirs.length; d++) {
    var dir = dirs[d], pol = FSCRYPT.policies[dir];
    if (pol.locked || !ENT.dirKeys[dir]) {
      if (ENT.fscryptBlobs[pol.id]) blobs[pol.id] = ENT.fscryptBlobs[pol.id];
      continue;
    }
    var entries = [];
    Array.from(vfs.keys()).sort().forEach(function (p) {
      if (p.indexOf(dir + '/') !== 0) return;
      var n = vfs.get(p);
      if (!n || ['file', 'dir', 'link'].indexOf(n.type) < 0) return;
      var e = { rel: p.slice(dir.length + 1), type: n.type, mode: n.mode,
                uid: n.uid || 0, gid: n.gid || 0, mtime: n.mtime };
      if (n.type === 'file') e.content = bytesToB64(toBytes(n.content));
      if (n.type === 'link') e.target = String(n.content || '');
      entries.push(e);
    });
    var key = await entImportMaster(ENT.dirKeys[dir]);
    blobs[pol.id] = await entAesEncrypt(key, enc(JSON.stringify(entries)),
      'mousekernel-fscrypt-v1:' + pol.id);
  }
  ENT.fscryptBlobs = blobs;
  return blobs;
}
async function entSerializeState() {
  var droppedObj = {};
  dropped.forEach(function (bytes, name) {
    droppedObj[name] = bytesToB64(bytes);
  });
  return {
    version: 1, savedAt: Date.now(),
    entries: entSnapshotEntries(),
    users: USERS, groups: GROUPS, audit: AUDIT.slice(-1000),
    lastlog: LASTLOG, partState: partState,
    dropped: droppedObj, fscrypt: FSCRYPT,
    fscryptBlobs: await entCollectFscryptBlobs(),
    quotaBytes: ENT_CFG.quotaBytes
  };
}
function entRestoreEntries(entries) {
  ENT.bypass++;
  try {
    (entries || []).forEach(function (e) {
      if (!e || !e.path || isEphemeralPath(e.path) || isSystemPath(e.path)) return;
      var parts = e.path.split('/').filter(Boolean), cur = '';
      for (var i = 0; i < parts.length - 1; i++) {
        cur += '/' + parts[i];
        if (!vfs.get(cur)) vfs.set(cur, node('dir', '', 0o755));
      }
      var content = '';
      if (e.type === 'file') {
        content = e.encoding === 'base64' ? b64ToBytes(e.content || '')
                                          : (e.content || '');
      } else if (e.type === 'link') content = e.target || '';
      var n = node(e.type, content, e.mode == null ? undefined : e.mode);
      n.uid = e.uid || 0; n.gid = e.gid || 0;
      if (e.mtime) n.mtime = e.mtime;
      vfs.set(e.path, n);
    });
  } finally { ENT.bypass--; }
}
async function entRestoreFscrypt() {
  ENT.dirKeys = {};
  var dirs = Object.keys(FSCRYPT.policies);
  for (var d = 0; d < dirs.length; d++) {
    var dir = dirs[d], pol = FSCRYPT.policies[dir];
    if (pol.locked) continue;
    try {
      var raw = await entAesDecrypt(ENT.masterKey, pol.wrapped,
        'mousekernel-fscrypt-key-v1:' + pol.id);
      ENT.dirKeys[dir] = raw;
      var blob = ENT.fscryptBlobs[pol.id];
      if (!blob) continue;
      var key = await entImportMaster(raw);
      var plain = await entAesDecrypt(key, blob,
        'mousekernel-fscrypt-v1:' + pol.id);
      var entries = JSON.parse(dec(plain));
      entRestoreEntries(entries.map(function (e) {
        return { path: dir + '/' + e.rel, type: e.type, mode: e.mode,
                 uid: e.uid, gid: e.gid, mtime: e.mtime,
                 content: e.content, encoding: 'base64', target: e.target };
      }));
    } catch (err) {
      audit('fscrypt-restore-failed', dir);
    }
  }
}
async function entApplyState(state) {
  USERS = state.users || [];
  GROUPS = state.groups || GROUPS;
  AUDIT = state.audit || [];
  AUDIT_LOG = AUDIT;
  LASTLOG = state.lastlog || {};
  if (state.partState) partState = state.partState;
  FSCRYPT = state.fscrypt || { policies: {} };
  ENT.fscryptBlobs = state.fscryptBlobs || {};
  dropped = new Map();
  Object.keys(state.dropped || {}).forEach(function (name) {
    dropped.set(name, b64ToBytes(state.dropped[name]));
  });
  buildRoot();
  entEnsureSystemFiles();
  entRestoreEntries(state.entries || []);
  refreshSystemFiles();
  entEnsureSystemFiles();
  await entRestoreFscrypt();
  syncBlockDevices();
  entRefreshAuditLog();
}

/* Atomic double-slot state write: write the new generation to the
 * other slot, then flip the pointer. A crash mid-write leaves the
 * previous generation intact and authenticated. */
async function flushRoot() {
  if (ROOT_MODE !== 'persistent') return false;
  if (rootSaveTimer) { clearTimeout(rootSaveTimer); rootSaveTimer = null; }
  if (!ENT.setupDone || ENT.locked || !ENT.masterKey) return false;
  var state = await entSerializeState();
  var plain = enc(JSON.stringify(state));
  if (ENT.plainState) {
    await entMetaPut('statePlain', dec(plain));
    return true;
  }
  var blob = await entAesEncrypt(ENT.masterKey, plain,
    'mousekernel-enterprise-state-v1');
  var nextSlot = ENT.stateSlot === 'A' ? 'B' : 'A';
  var generation = ENT.generation + 1;
  await entMetaPut('state' + nextSlot,
    JSON.stringify({ generation: generation, iv: blob.iv, data: blob.data }));
  await entMetaPut('statePtr',
    JSON.stringify({ slot: nextSlot, generation: generation }));
  ENT.stateSlot = nextSlot;
  ENT.generation = generation;
  return true;
}
function scheduleRootSave() {
  if (ROOT_MODE !== 'persistent' || rootRestoring) return;
  if (ENT.locked || !ENT.setupDone) return;
  if (rootSaveTimer) clearTimeout(rootSaveTimer);
  rootSaveTimer = setTimeout(function () {
    rootSaveTimer = null;
    flushRoot().catch(function () {});
  }, 120);
}
async function loadRootSnapshot() {
  /* Load only the LUKS-style header + pointer. User data stays
   * encrypted until login/unlock. */
  var rawHeader = await entMetaGet('luksHeader');
  if (rawHeader) {
    try {
      ENT.header = typeof rawHeader === 'string' ? JSON.parse(rawHeader)
                                                 : rawHeader;
      ENT.setupDone = true;
      ENT.locked = true;
    } catch (e) { ENT.header = null; }
  }
  var rawPtr = await entMetaGet('statePtr');
  if (rawPtr) {
    try {
      var ptr = typeof rawPtr === 'string' ? JSON.parse(rawPtr) : rawPtr;
      ENT.stateSlot = ptr.slot || null;
      ENT.generation = ptr.generation || 0;
    } catch (e) {}
  }
  if (!ENT.setupDone && !ENT_CFG.requireEncryption) {
    ENT.plainState = true;
    ENT.setupDone = true;
    ENT.locked = false;
    ENT.masterRaw = entRandom(32);
    ENT.masterKey = await entImportMaster(ENT.masterRaw);
    USERS = [{ name: 'root', uid: 0, gid: 0, home: '/root',
               shell: '/bin/bash', groups: ['root', 'sudo'], pass: null }];
    ENT.user = USERS[0];
    var rawPlain = await entMetaGet('statePlain');
    if (rawPlain && ROOT_MODE === 'persistent') {
      try { await entApplyState(JSON.parse(rawPlain)); } catch (e) {}
    }
  }
}
async function entReadStateBlob() {
  if (ENT.plainState) {
    var raw = await entMetaGet('statePlain');
    return raw ? JSON.parse(raw) : null;
  }
  var slots = ENT.stateSlot ? [ENT.stateSlot,
    ENT.stateSlot === 'A' ? 'B' : 'A'] : ['A', 'B'];
  var lastErr = null;
  for (var i = 0; i < slots.length; i++) {
    var rawSlot = await entMetaGet('state' + slots[i]);
    if (!rawSlot) continue;
    try {
      var rec = typeof rawSlot === 'string' ? JSON.parse(rawSlot) : rawSlot;
      var plain = await entAesDecrypt(ENT.masterKey, rec,
        'mousekernel-enterprise-state-v1');
      ENT.stateSlot = slots[i];
      ENT.generation = rec.generation || ENT.generation;
      return JSON.parse(dec(plain));
    } catch (e) { lastErr = e; }
  }
  if (lastErr) throw new Error('encrypted state authentication failed ' +
    '(tampered or corrupt): ' + lastErr.message);
  return null;
}

/* ---- system files, users, groups ---- */
function entEnsureSystemFiles() {
  function dir(p, mode, uid, gid) {
    if (!vfs.get(p)) {
      var n = node('dir', '', mode == null ? 0o755 : mode);
      n.uid = uid || 0; n.gid = gid || 0;
      vfs.set(p, n);
    }
  }
  function file(p, content, mode, uid, gid) {
    var n = node('file', content, mode == null ? 0o644 : mode);
    n.uid = uid || 0; n.gid = gid || 0;
    vfs.set(p, n);
  }
  ['/home', '/root', '/usr', '/usr/bin', '/usr/share', '/var', '/var/log',
   '/etc/skel'].forEach(function (p) { dir(p); });
  vfs.get('/root').mode = 0o700;
  file('/etc/hostname', ENT_CFG.hostname + '\n');
  file('/etc/os-release',
    'NAME="MouseKernel Enterprise"\nID=mousekernel-enterprise\n' +
    'VERSION="' + VERSION + '"\nPRETTY_NAME="MouseKernel ' + VERSION +
    ' enterprise (' + KERNEL_RELEASE + ')"\nVERSION_ID="' + VERSION + '"\n');
  file('/etc/passwd', USERS.map(function (u) {
    return [u.name, 'x', u.uid, u.gid, '', u.home, u.shell].join(':');
  }).join('\n') + (USERS.length ? '\n' : ''));
  file('/etc/group', GROUPS.map(function (g) {
    var members = USERS.filter(function (u) {
      return (u.groups || []).indexOf(g.name) >= 0;
    }).map(function (u) { return u.name; }).join(',');
    return [g.name, 'x', g.gid, members].join(':');
  }).join('\n') + '\n');
  file('/etc/shadow', USERS.map(function (u) {
    return u.name + ':' + (u.pass ? '$pbkdf2-sha256$' + u.pass.iterations +
      '$' + u.pass.salt + '$' + u.pass.hash : '!') + ':0:0:99999:7:::';
  }).join('\n') + (USERS.length ? '\n' : ''), 0o600);
  file('/etc/sudoers',
    '# MouseKernel enterprise sudo policy\n' +
    'root ALL=(ALL:ALL) ALL\n%sudo ALL=(ALL:ALL) ALL\n', 0o440);
  if (!vfs.get('/var/log/audit.log')) file('/var/log/audit.log', '', 0o640, 0, 4);
  USERS.forEach(function (u) {
    if (u.home && u.home !== '/root') dir(u.home, 0o750, u.uid, u.gid);
  });
  entRefreshAuditLog();
}
function entFindUser(name) {
  return USERS.filter(function (u) { return u.name === name; })[0] || null;
}
function entFindGroup(name) {
  return GROUPS.filter(function (g) { return g.name === name; })[0] || null;
}
function entUserGids(user) {
  if (!user) return [0];
  var gids = [user.gid];
  (user.groups || []).forEach(function (name) {
    var g = entFindGroup(name);
    if (g && gids.indexOf(g.gid) < 0) gids.push(g.gid);
  });
  return gids;
}
function newSession(user) {
  if (!user && ENT.locked) {
    user = { name: 'locked', uid: 65534, gid: 65534, home: '/',
             shell: '/bin/bash', groups: [] };
  }
  var u = user || ENT.user || { name: 'root', uid: 0, gid: 0,
    home: '/root', shell: '/bin/bash', groups: ['root', 'sudo'] };
  return {
    vars: { PATH: '/bin:/sbin:/usr/bin', HOME: u.home, USER: u.name,
            LOGNAME: u.name, SHELL: u.shell || '/bin/bash', TERM: 'linux',
            HOSTNAME: ENT_CFG.hostname, PWD: u.home, OLDPWD: '',
            IFS: ' \t\n', LANG: 'C.UTF-8' },
    cwd: u.home, lastCode: 0, functions: {}, positional: [],
    aliases: {}, arrays: {}, umask: 0o027, exited: false,
    user: u.name, uid: u.uid, gid: u.gid, gids: entUserGids(u),
    history: [], bashMode: true
  };
}

/* ---- permissions (owner/group/other, root bypass, sticky /tmp) ---- */
function entPerm(sess, nodeLike, bit) {
  /* bit: 4 read, 2 write, 1 execute */
  if (ENT.bypass > 0) return true;
  var uid = sess && sess.uid != null ? sess.uid
    : (ENT.user ? ENT.user.uid : 0);
  if (uid === 0) return true;
  if (!nodeLike) return false;
  var mode = nodeLike.mode == null ? 0o644 : nodeLike.mode;
  if ((nodeLike.uid || 0) === uid) return !!(mode & (bit << 6));
  var gids = (sess && sess.gids) || entUserGids(ENT.user);
  if (gids.indexOf(nodeLike.gid || 0) >= 0) return !!(mode & (bit << 3));
  return !!(mode & bit);
}
function entResolveLink(p, depth) {
  depth = depth || 0;
  if (depth > 16) return p;
  var n = vfs.get(p);
  if (n && n.type === 'link') {
    var target = String(n.content || '');
    return entResolveLink(normPath(target, parentPath(p)), depth + 1);
  }
  return p;
}
function entQuotaCheck(extraBytes) {
  var quota = ENT_CFG.quotaBytes ||
    (ensurePartState().vfsSizeMiB * MiB);
  return usedBytes() + extraBytes <= quota;
}

/* VFS overrides with permission + link + quota enforcement. These
 * hoisted declarations replace the base implementations. */
function vfsStat(path, cwd) {
  var p = normPath(path, cwd);
  var _m = mountResolve(p);
  if (_m) return mountStat(_m, p);
  if (p === '/dropped' || p.indexOf('/dropped/') === 0) {
    if (p === '/dropped') return { path: p, type: 'dir', size: 0, mode: 0o755, uid: 0, gid: 0, mtime: bootTime };
    var dn = p.slice('/dropped/'.length);
    if (dropped.has(dn)) return { path: p, type: 'file', size: dropped.get(dn).length, mode: 0o644, uid: 0, gid: 0, mtime: bootTime };
    return null;
  }
  if (p.indexOf('/proc/self/') === 0) {
    var sn = p.slice('/proc/self/'.length);
    if (sn === 'cmdline') return { path: p, type: 'file', size: 3, mode: 0o444, uid: 0, gid: 0, mtime: bootTime };
    if (sn === 'status') return { path: p, type: 'file', size: 64, mode: 0o444, uid: 0, gid: 0, mtime: bootTime };
    return null;
  }
  var rp = entResolveLink(p);
  var n = vfs.get(rp);
  if (!n) return null;
  var size = 0;
  if (n.type === 'file') size = toBytes(n.content).length;
  else if (n.type === 'proc') size = (procContent(n.content) || '').length;
  else if (n.type === 'link') size = String(n.content || '').length;
  return { path: p, type: n.type === 'proc' || n.type === 'dev' ? 'file' : n.type,
           size: size, mode: n.mode, uid: n.uid, gid: n.gid, mtime: n.mtime,
           rawType: n.type, target: n.type === 'link' ? String(n.content || '') : undefined };
}
function vfsRead(path, cwd) {
  var p = normPath(path, cwd);
  var _m = mountResolve(p);
  if (_m) return mountRead(_m);
  if (p.indexOf('/dropped/') === 0) {
    var dn = p.slice('/dropped/'.length);
    return dropped.has(dn) ? dropped.get(dn) : null;
  }
  if (p === '/proc/self/cmdline') return enc('bash\0');
  if (p === '/proc/self/status') {
    var u = ENT.user || { name: 'root', uid: 0, gid: 0 };
    return enc('Name:\tbash\nPid:\t2\nPPid:\t1\nUid:\t' + u.uid + '\t' +
      u.uid + '\t' + u.uid + '\t' + u.uid + '\nGid:\t' + u.gid + '\t' +
      u.gid + '\t' + u.gid + '\t' + u.gid + '\n');
  }
  var rp = entResolveLink(p);
  var n = vfs.get(rp);
  if (!n) return null;
  if (n.type === 'dir') return null;
  if (n.type === 'proc') return enc(procContent(n.content) || '');
  if (n.type === 'dev') {
    if (n.content === 'zero') return new Uint8Array(4096);
    if (n.content === 'random' || n.content === 'urandom') {
      return entRandom(256);
    }
    return new Uint8Array(0);
  }
  if (!entPerm(session, n, 4)) return null;
  return toBytes(n.content);
}
function vfsWrite(path, data, cwd, append) {
  var p = normPath(path, cwd);
  var _m = mountResolve(p);
  if (_m) return mountWrite(_m, data, append);
  if (p.indexOf('/dropped/') === 0) {
    storeDropped(p.slice('/dropped/'.length), data);
    return true;
  }
  var rp = entResolveLink(p);
  var n = vfs.get(rp);
  if (n && n.type === 'dev') {
    if (n.content === 'console' || n.content === 'tty1' ||
        n.content === 'ttyAMA0') {
      if (terminal) terminal.write(dec(toBytes(data)));
    }
    return true;
  }
  if (n && (n.type === 'proc' || n.type === 'dir')) return false;
  if (p.indexOf('/proc/') === 0 || p.indexOf('/dev/') === 0) return false;
  var parent = vfs.get(parentPath(rp));
  if (!parent || parent.type !== 'dir') return false;
  if (n) { if (!entPerm(session, n, 2)) return false; }
  else if (!entPerm(session, parent, 2)) return false;
  var bytes = toBytes(data);
  if (n && append) {
    var old = toBytes(n.content);
    var joined = new Uint8Array(old.length + bytes.length);
    joined.set(old); joined.set(bytes, old.length);
    bytes = joined;
  }
  var delta = bytes.length - (n ? toBytes(n.content).length : 0);
  if (delta > 0 && !entQuotaCheck(delta)) return false;
  var text = dec(bytes);
  var content = (enc(text).length === bytes.length) ? text : bytes;
  if (n) { n.content = content; n.mtime = Date.now(); }
  else {
    var nn = node('file', content, 0o666 & ~((session && session.umask) || 0o027));
    nn.uid = session && session.uid != null ? session.uid : 0;
    nn.gid = session && session.gid != null ? session.gid : 0;
    vfs.set(rp, nn);
  }
  scheduleRootSave();
  return true;
}
function vfsMkdir(path, cwd) {
  var p = normPath(path, cwd);
  var _m = mountResolve(p);
  if (_m) return mountMkdir(_m);
  if (vfsStat(p)) return false;
  var parent = vfs.get(parentPath(p));
  if (!parent || parent.type !== 'dir') return false;
  if (!entPerm(session, parent, 2)) return false;
  var nn = node('dir', '', 0o777 & ~((session && session.umask) || 0o027));
  nn.uid = session && session.uid != null ? session.uid : 0;
  nn.gid = session && session.gid != null ? session.gid : 0;
  vfs.set(p, nn);
  scheduleRootSave();
  return true;
}
function vfsRemove(path, cwd, recursive) {
  var p = normPath(path, cwd);
  var _m = mountResolve(p);
  if (_m && _m.rel !== '/') return mountRemove(_m, recursive);
  if (p === '/' || p === '/bin' || p === '/sbin' || p === '/proc' ||
      p === '/dev' || p === '/etc' || p === '/home') return false;
  if (p.indexOf('/dropped/') === 0) {
    var dn = p.slice('/dropped/'.length);
    if (!dropped.has(dn)) return false;
    dropped.delete(dn); scheduleRootSave(); return true;
  }
  var raw = vfs.get(p);
  if (!raw) return false;
  var parent = vfs.get(parentPath(p));
  if (parent && !entPerm(session, parent, 2)) return false;
  if (parent && (parent.mode & 0o1000) && session && session.uid !== 0 &&
      (raw.uid || 0) !== session.uid) return false; /* sticky bit */
  if (raw.type === 'dir') {
    var kids = vfsList(p) || [];
    if (kids.length && !recursive) return false;
    var ok = true;
    kids.forEach(function (k) {
      if (!vfsRemove(p + '/' + k, '/', true)) ok = false;
    });
    if (!ok) return false;
  }
  var removed = vfs.delete(p);
  if (removed) scheduleRootSave();
  return removed;
}

/* ---- setup / unlock / lock ---- */
function entCheckPasswordPolicy(password) {
  if (!password || password.length < ENT_CFG.passwordMinLength) {
    throw new Error('password must be at least ' +
      ENT_CFG.passwordMinLength + ' characters');
  }
}
async function entSetup(opts) {
  opts = opts || {};
  await start(MODE === 'manual' ? 'headless' : MODE);
  if (ENT.setupDone && ENT.header) {
    throw new Error('already set up (use cryptsetup luksFormat to reinitialize)');
  }
  var username = opts.username || 'admin';
  if (!/^[a-z_][a-z0-9_-]*$/.test(username)) {
    throw new Error('invalid username: ' + username);
  }
  entCheckPasswordPolicy(opts.password);
  var iterations = ENT_CFG.pbkdf2Iterations;
  var masterRaw = entRandom(32);
  var recovery = entRecoveryKey();
  var userSlot = await entWrapWithPassword(opts.password, masterRaw, iterations);
  userSlot.id = 0; userSlot.type = 'user'; userSlot.username = username;
  var recSlot = await entWrapWithPassword(
    entNormalizeRecovery(recovery), masterRaw, iterations);
  recSlot.id = 1; recSlot.type = 'recovery'; recSlot.username = null;
  ENT.header = {
    version: 1, cipher: 'AES-GCM-256',
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: iterations },
    slots: [userSlot, recSlot], createdAt: entNow()
  };
  ENT.masterRaw = masterRaw;
  ENT.masterKey = await entImportMaster(masterRaw);
  ENT.setupDone = true;
  ENT.locked = false;
  ENT.plainState = false;
  var admin = {
    name: username, uid: 1000, gid: 1000, home: '/home/' + username,
    shell: '/bin/bash', groups: ['sudo', 'users', 'adm'],
    pass: await entHashPassword(opts.password, iterations)
  };
  USERS = [
    { name: 'root', uid: 0, gid: 0, home: '/root', shell: '/bin/bash',
      groups: ['root', 'sudo'], pass: null },
    admin
  ];
  if (!entFindGroup(username)) GROUPS.push({ name: username, gid: 1000 });
  ENT.user = admin;
  buildRoot();
  entEnsureSystemFiles();
  refreshSystemFiles();
  entEnsureSystemFiles();
  session = newSession(admin);
  audit('setup', 'admin=' + username);
  audit('login', 'method=setup');
  LASTLOG[username] = { ts: entNow(), tty: MODE };
  if (ROOT_MODE === 'persistent') {
    await entMetaPut('luksHeader', JSON.stringify(ENT.header));
    await flushRoot();
  }
  entTouch();
  return { username: username, recoveryKey: recovery };
}
async function entUnlock(password, username) {
  await start(MODE === 'manual' ? 'headless' : MODE);
  if (!ENT.setupDone) throw new Error('not set up: call Unionx.setup() first');
  if (!ENT.locked) return { user: ENT.user && ENT.user.name };
  if (Date.now() < ENT.lockUntil) {
    throw new Error('too many failed attempts; try again in ' +
      Math.ceil((ENT.lockUntil - Date.now()) / 1000) + 's');
  }
  var slots = ENT.header.slots.slice();
  if (username) {
    slots = slots.filter(function (s) {
      return s.username === username || s.type === 'recovery';
    });
  }
  var masterRaw = null, usedSlot = null;
  for (var i = 0; i < slots.length; i++) {
    try {
      masterRaw = await entUnwrapWithPassword(
        slots[i].type === 'recovery' ? entNormalizeRecovery(password)
                                    : password, slots[i]);
      usedSlot = slots[i];
      break;
    } catch (e) { /* try next slot */ }
  }
  if (!masterRaw) {
    ENT.failed++;
    var delay = Math.min(ENT_CFG.lockoutBaseMs * Math.pow(2, ENT.failed - 1),
      30000);
    if (ENT.failed >= 5) ENT.lockUntil = Date.now() + 30000;
    audit('login-failed', 'user=' + (username || '-'));
    await sleepMs(delay);
    throw new Error('unlock failed: wrong password or recovery key');
  }
  ENT.masterRaw = masterRaw;
  ENT.masterKey = await entImportMaster(masterRaw);
  var state = null;
  try {
    state = ROOT_MODE === 'persistent' ? await entReadStateBlob() : null;
  } catch (e) {
    ENT.masterRaw.fill(0); ENT.masterRaw = null; ENT.masterKey = null;
    audit('unlock-tamper', e.message);
    throw e;
  }
  ENT.locked = false;
  ENT.failed = 0;
  if (state) await entApplyState(state);
  else {
    buildRoot(); entEnsureSystemFiles(); refreshSystemFiles();
    entEnsureSystemFiles();
  }
  var user = usedSlot.username ? entFindUser(usedSlot.username)
    : (USERS.filter(function (u) { return u.uid === 1000; })[0] || USERS[0]);
  if (username && usedSlot.type === 'recovery') {
    user = entFindUser(username) || user;
  }
  ENT.user = user;
  session = newSession(user);
  audit('login', 'method=' + usedSlot.type);
  if (user) LASTLOG[user.name] = { ts: entNow(), tty: MODE };
  entTouch();
  await flushRoot();
  return { user: user && user.name, method: usedSlot.type };
}
async function entLock(reason) {
  if (ENT.locked) return false;
  try { await flushRoot(); } catch (e) {}
  audit('lock', reason || 'manual');
  try { await flushRoot(); } catch (e) {}
  if (ENT.masterRaw) ENT.masterRaw.fill(0);
  Object.keys(ENT.dirKeys).forEach(function (k) {
    ENT.dirKeys[k].fill(0); delete ENT.dirKeys[k];
  });
  ENT.masterRaw = null;
  ENT.masterKey = null;
  ENT.user = null;
  ENT.locked = true;
  buildRoot();
  entEnsureSystemFiles();
  refreshSystemFiles();
  entEnsureSystemFiles();
  session = newSession({ name: 'locked', uid: 65534, gid: 65534,
    home: '/', shell: '/bin/bash', groups: [] });
  if (terminal) {
    terminal.clear();
    terminal.write('MouseKernel enterprise: session locked.\n');
    entTtyShowLogin();
  }
  return true;
}
function entStatus() {
  return {
    edition: 'enterprise', version: VERSION,
    kernelRelease: KERNEL_RELEASE, setupDone: ENT.setupDone,
    locked: ENT.locked, user: ENT.user ? ENT.user.name : null,
    rootMode: ROOT_MODE, encrypted: !!ENT.header,
    cipher: 'AES-GCM-256', kdf: 'PBKDF2-HMAC-SHA256',
    pbkdf2Iterations: ENT_CFG.pbkdf2Iterations,
    sessionTimeoutSec: ENT_CFG.sessionTimeoutSec,
    fscryptDirs: Object.keys(FSCRYPT.policies),
    generation: ENT.generation
  };
}

/* ---- enterprise commands ---- */
function entRequireRoot(sess, io, prog) {
  if (sess && sess.uid !== 0) {
    io.writeErr(prog + ': permission denied (root required; use sudo)\n');
    return false;
  }
  return true;
}
async function entPromptPassword(sess, io, prompt) {
  if (io.tty && terminal) {
    io.write(prompt);
    var pw = '';
    while (true) {
      var key = await terminal.readKey(0);
      if (key === '\r' || key === '\n' || key === 'Enter') break;
      if (key === '\x03') { io.write('\n'); return null; }
      if (key === '\x7f' || key === 'Backspace') pw = pw.slice(0, -1);
      else if (key && key.length === 1) pw += key;
    }
    io.write('\n');
    return pw;
  }
  var line = String(io.stdin || '').split('\n')[0];
  return line || null;
}
PROGRAMS['cryptsetup'] = async function (args, sess, io) {
  var cmd = args[0];
  if (!cmd || cmd === '--help' || cmd === '-h') {
    io.write('usage: cryptsetup luksFormat|luksOpen|luksClose|status|' +
      'luksAddKey|isLuks [args]\n' +
      'LUKS-style volume encryption (AES-GCM-256, PBKDF2-HMAC-SHA256).\n' +
      'Not byte-compatible with real LUKS.\n');
    return cmd ? 0 : 1;
  }
  if (cmd === 'status') {
    var st = entStatus();
    io.write('volume: ' + (st.encrypted ? 'LUKS-style header present'
                                       : 'not formatted') + '\n');
    io.write('cipher: AES-GCM-256  kdf: PBKDF2-HMAC-SHA256 (' +
      st.pbkdf2Iterations + ' iterations)\n');
    io.write('state: ' + (st.locked ? 'locked' : 'unlocked as ' + st.user) +
      '  root: ' + st.rootMode + '  generation: ' + st.generation + '\n');
    io.write('key slots: ' + (ENT.header
      ? ENT.header.slots.map(function (s) {
          return s.id + ':' + s.type +
            (s.username ? '(' + s.username + ')' : '');
        }).join(' ') : '(none)') + '\n');
    return 0;
  }
  if (cmd === 'isLuks') return ENT.header ? 0 : 1;
  if (cmd === 'luksClose' || cmd === 'close') {
    await entLock('cryptsetup');
    io.write('volume locked; key material wiped\n');
    return 0;
  }
  if (cmd === 'luksOpen' || cmd === 'open') {
    if (!ENT.locked) { io.write('already unlocked\n'); return 0; }
    var pw = await entPromptPassword(sess, io, 'Enter passphrase: ');
    if (pw == null) return 1;
    try {
      var r = await entUnlock(pw);
      io.write('unlocked as ' + r.user + '\n');
      return 0;
    } catch (e) { io.writeErr('cryptsetup: ' + e.message + '\n'); return 1; }
  }
  if (cmd === 'luksFormat') {
    if (!entRequireRoot(sess, io, 'cryptsetup')) return 1;
    io.writeErr('cryptsetup: volume is already formatted and unlocked. ' +
      'Use IndexedDB clear in the bootloader / browser to reinitialize ' +
      'from scratch; formatting in place would destroy the running root.\n');
    return 1;
  }
  if (cmd === 'luksAddKey') {
    if (!entRequireRoot(sess, io, 'cryptsetup')) return 1;
    var rec = entRecoveryKey();
    var slot = await entWrapWithPassword(entNormalizeRecovery(rec),
      ENT.masterRaw, ENT_CFG.pbkdf2Iterations);
    slot.id = ENT.header.slots.length;
    slot.type = 'recovery'; slot.username = null;
    ENT.header.slots.push(slot);
    if (ROOT_MODE === 'persistent') {
      await entMetaPut('luksHeader', JSON.stringify(ENT.header));
    }
    audit('cryptsetup-addkey', 'slot=' + slot.id);
    io.write('new recovery key (shown once): ' + rec + '\n');
    return 0;
  }
  io.writeErr('cryptsetup: unknown command ' + cmd + '\n');
  return 1;
};
PROGRAMS['fscrypt'] = async function (args, sess, io) {
  var cmd = args[0];
  if (!cmd || cmd === '--help' || cmd === '-h') {
    io.write('usage: fscrypt setup|encrypt <dir>|status|lock <dir>|' +
      'unlock <dir>\nPer-directory AES-GCM-256 encryption; filenames ' +
      'and contents are ciphertext at rest.\n');
    return cmd ? 0 : 1;
  }
  if (cmd === 'setup') {
    io.write('fscrypt: protector is the volume master key (login unlocks)\n');
    return 0;
  }
  if (cmd === 'status') {
    var dirs = Object.keys(FSCRYPT.policies);
    if (!dirs.length) io.write('(no encrypted directories)\n');
    dirs.forEach(function (d) {
      io.write(d + ': ' + (FSCRYPT.policies[d].locked ? 'locked' : 'unlocked') +
        ' policy=' + FSCRYPT.policies[d].id + '\n');
    });
    return 0;
  }
  var dir = args[1] ? normPath(args[1], sess.cwd) : null;
  if (!dir) { io.writeErr('usage: fscrypt ' + cmd + ' <dir>\n'); return 1; }
  if (cmd === 'encrypt') {
    var st = vfsStat(dir);
    if (!st || st.type !== 'dir') {
      io.writeErr('fscrypt: ' + args[1] + ': not a directory\n'); return 1;
    }
    if (FSCRYPT.policies[dir]) {
      io.write('fscrypt: ' + dir + ' already encrypted\n'); return 0;
    }
    var raw = entRandom(32);
    var id = bytesToB64(entRandom(9)).replace(/[^A-Za-z0-9]/g, '');
    var wrapped = await entAesEncrypt(ENT.masterKey, raw,
      'mousekernel-fscrypt-key-v1:' + id);
    FSCRYPT.policies[dir] = { id: id, wrapped: wrapped, locked: false,
                              created: entNow() };
    ENT.dirKeys[dir] = raw;
    audit('fscrypt-encrypt', dir);
    await flushRoot();
    io.write('fscrypt: ' + dir + ' encrypted (policy ' + id + ')\n');
    return 0;
  }
  if (cmd === 'lock') {
    var pol = FSCRYPT.policies[dir];
    if (!pol) { io.writeErr('fscrypt: ' + dir + ': not encrypted\n'); return 1; }
    await flushRoot(); /* blobs now hold current contents */
    pol.locked = true;
    ENT.bypass++;
    try {
      (vfsList(dir) || []).forEach(function (name) {
        vfsRemove(dir + '/' + name, '/', true);
      });
    } finally { ENT.bypass--; }
    if (ENT.dirKeys[dir]) { ENT.dirKeys[dir].fill(0); delete ENT.dirKeys[dir]; }
    audit('fscrypt-lock', dir);
    await flushRoot();
    io.write('fscrypt: ' + dir + ' locked\n');
    return 0;
  }
  if (cmd === 'unlock') {
    var pol2 = FSCRYPT.policies[dir];
    if (!pol2) { io.writeErr('fscrypt: ' + dir + ': not encrypted\n'); return 1; }
    pol2.locked = false;
    await entRestoreFscrypt();
    audit('fscrypt-unlock', dir);
    await flushRoot();
    io.write('fscrypt: ' + dir + ' unlocked\n');
    return 0;
  }
  io.writeErr('fscrypt: unknown command ' + cmd + '\n');
  return 1;
};
PROGRAMS['useradd'] = async function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('usage: useradd [-m] [-G group,...] [-s shell] <name>\n' +
      'Creates a user; set its password with passwd (also creates its ' +
      'volume key slot so it can log in and decrypt).\n');
    return 0;
  }
  if (!entRequireRoot(sess, io, 'useradd')) return 1;
  var groups = ['users'], shell = '/bin/bash', name = null;
  for (var i = 0; i < args.length; i++) {
    if (args[i] === '-G') groups = groups.concat(args[++i].split(','));
    else if (args[i] === '-s') shell = args[++i];
    else if (args[i][0] !== '-') name = args[i];
  }
  if (!name || !/^[a-z_][a-z0-9_-]*$/.test(name)) {
    io.writeErr('useradd: invalid user name\n'); return 1;
  }
  if (entFindUser(name)) {
    io.writeErr('useradd: user ' + name + ' already exists\n'); return 1;
  }
  var uid = 1000;
  USERS.forEach(function (u) { if (u.uid >= uid) uid = u.uid + 1; });
  if (!entFindGroup(name)) GROUPS.push({ name: name, gid: uid });
  var user = { name: name, uid: uid, gid: uid, home: '/home/' + name,
               shell: shell, groups: groups, pass: null };
  USERS.push(user);
  ENT.bypass++;
  try {
    if (!vfs.get(user.home)) {
      var hn = node('dir', '', 0o750); hn.uid = uid; hn.gid = uid;
      vfs.set(user.home, hn);
    }
  } finally { ENT.bypass--; }
  entEnsureSystemFiles();
  audit('useradd', name);
  await flushRoot();
  io.write('user ' + name + ' created (uid ' + uid + '); set a password ' +
    'with: passwd ' + name + '\n');
  return 0;
};
PROGRAMS['passwd'] = async function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('usage: passwd [user]\n'); return 0;
  }
  var name = args.filter(function (a) { return a[0] !== '-'; })[0] ||
    sess.user;
  var user = entFindUser(name);
  if (!user) { io.writeErr('passwd: user ' + name + ' does not exist\n'); return 1; }
  if (sess.uid !== 0 && sess.user !== name) {
    io.writeErr('passwd: permission denied\n'); return 1;
  }
  var pw = await entPromptPassword(sess, io, 'New password: ');
  if (pw == null) return 1;
  try { entCheckPasswordPolicy(pw); }
  catch (e) { io.writeErr('passwd: ' + e.message + '\n'); return 1; }
  if (io.tty) {
    var pw2 = await entPromptPassword(sess, io, 'Retype new password: ');
    if (pw2 !== pw) { io.writeErr('passwd: passwords do not match\n'); return 1; }
  }
  user.pass = await entHashPassword(pw, ENT_CFG.pbkdf2Iterations);
  /* volume key slot for this user (login decrypts) */
  ENT.header.slots = ENT.header.slots.filter(function (s) {
    return !(s.type === 'user' && s.username === name);
  });
  var slot = await entWrapWithPassword(pw, ENT.masterRaw,
    ENT_CFG.pbkdf2Iterations);
  slot.id = ENT.header.slots.length;
  slot.type = 'user'; slot.username = name;
  ENT.header.slots.push(slot);
  if (ROOT_MODE === 'persistent') {
    await entMetaPut('luksHeader', JSON.stringify(ENT.header));
  }
  audit('passwd', name);
  await flushRoot();
  io.write('passwd: password updated for ' + name + '\n');
  return 0;
};
PROGRAMS['sudo'] = async function (args, sess, io) {
  if (args.indexOf('--help') >= 0 || !args.length) {
    io.write('usage: sudo [-S] [-u user] <command...>\n'); return args.length ? 0 : 1;
  }
  var stdinPw = false, target = 'root', rest = args.slice();
  while (rest.length && rest[0][0] === '-') {
    if (rest[0] === '-S') { stdinPw = true; rest.shift(); }
    else if (rest[0] === '-u') { target = rest[1]; rest = rest.slice(2); }
    else break;
  }
  if (!rest.length) { io.writeErr('usage: sudo <command...>\n'); return 1; }
  var me = entFindUser(sess.user);
  if (sess.uid !== 0 && (!me || (me.groups || []).indexOf('sudo') < 0)) {
    audit('sudo-denied', sess.user + ' -> ' + rest.join(' '));
    io.writeErr('sudo: ' + sess.user + ' is not in the sudoers file\n');
    return 1;
  }
  if (sess.uid !== 0) {
    var pw = stdinPw
      ? String(io.stdin || '').split('\n')[0]
      : await entPromptPassword(sess, io,
          '[sudo] password for ' + sess.user + ': ');
    if (pw == null || !(await entVerifyPassword(pw, me.pass))) {
      audit('sudo-failed', sess.user);
      io.writeErr('sudo: authentication failure\n');
      return 1;
    }
    io = { stdin: stdinPw
             ? String(io.stdin || '').split('\n').slice(1).join('\n')
             : io.stdin,
           tty: io.tty, write: io.write, writeErr: io.writeErr,
           readKey: io.readKey, term: io.term };
  }
  var targetUser = entFindUser(target) ||
    { name: 'root', uid: 0, gid: 0, home: '/root', groups: ['root'] };
  audit('sudo', sess.user + ' -> ' + target + ': ' + rest.join(' '));
  var saved = { uid: sess.uid, gid: sess.gid, gids: sess.gids,
                user: sess.user, home: sess.vars.HOME };
  sess.uid = targetUser.uid; sess.gid = targetUser.gid;
  sess.gids = entUserGids(targetUser); sess.user = targetUser.name;
  try {
    return await runShell(rest.map(function (a) {
      return "'" + String(a).replace(/'/g, "'\\''") + "'";
    }).join(' '), sess, io);
  } finally {
    sess.uid = saved.uid; sess.gid = saved.gid; sess.gids = saved.gids;
    sess.user = saved.user; sess.vars.HOME = saved.home;
  }
};
PROGRAMS['su'] = async function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('usage: su [-] [user] [-c command]\n'); return 0;
  }
  var ci = args.indexOf('-c');
  var name = args.filter(function (a, i) {
    return a[0] !== '-' && (ci < 0 || i < ci);
  })[0] || 'root';
  var user = entFindUser(name);
  if (!user) { io.writeErr('su: user ' + name + ' does not exist\n'); return 1; }
  if (sess.uid !== 0) {
    if (!user.pass) {
      io.writeErr('su: authentication failure (account has no password; ' +
        'use sudo)\n');
      return 1;
    }
    var pw = await entPromptPassword(sess, io, 'Password: ');
    if (pw == null || !(await entVerifyPassword(pw, user.pass))) {
      audit('su-failed', sess.user + ' -> ' + name);
      io.writeErr('su: authentication failure\n');
      return 1;
    }
  }
  audit('su', sess.user + ' -> ' + name);
  var saved = { uid: sess.uid, gid: sess.gid, gids: sess.gids,
                user: sess.user, cwd: sess.cwd };
  sess.uid = user.uid; sess.gid = user.gid; sess.gids = entUserGids(user);
  sess.user = user.name;
  sess.vars.USER = user.name; sess.vars.LOGNAME = user.name;
  sess.vars.HOME = user.home;
  if (args.indexOf('-') >= 0) { sess.cwd = user.home; sess.vars.PWD = user.home; }
  try {
    if (ci >= 0) return await runShell(args[ci + 1] || '', sess, io);
    io.write('su: now ' + name + ' (exit returns to ' + saved.user + ')\n');
    return 0; /* session stays switched until exit/logout handling */
  } finally {
    if (ci >= 0) {
      sess.uid = saved.uid; sess.gid = saved.gid; sess.gids = saved.gids;
      sess.user = saved.user; sess.vars.USER = saved.user;
      sess.vars.LOGNAME = saved.user;
    }
  }
};
PROGRAMS['groups'] = function (args, sess, io) {
  var name = args[0] || sess.user;
  var user = entFindUser(name);
  if (!user) { io.writeErr('groups: ' + name + ': no such user\n'); return 1; }
  io.write((args[0] ? name + ' : ' : '') +
    [name].concat(user.groups || []).join(' ') + '\n');
  return 0;
};
PROGRAMS['lock'] = async function (args, sess, io) {
  io.write('locking session...\n');
  await entLock('manual');
  return 0;
};
PROGRAMS['logout'] = async function (args, sess, io) {
  await entLock('logout');
  return 0;
};
PROGRAMS['auditctl'] = function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('usage: auditctl [-n N]  show audit log\n'); return 0;
  }
  var ni = args.indexOf('-n');
  var n = ni >= 0 ? parseInt(args[ni + 1], 10) || 50 : 50;
  AUDIT.slice(-n).forEach(function (a) {
    io.write(a.ts + ' user=' + a.user + ' event=' + a.event +
      (a.detail ? ' ' + a.detail : '') + '\n');
  });
  return 0;
};
PROGRAMS['lastlog'] = function (args, sess, io) {
  io.write('Username         Port     From             Latest\n');
  USERS.forEach(function (u) {
    var l = LASTLOG[u.name];
    io.write(u.name.padEnd(17) + (l ? l.tty : '').padEnd(9) +
      ''.padEnd(17) + (l ? l.ts : '**Never logged in**') + '\n');
  });
  return 0;
};
PROGRAMS['quota'] = function (args, sess, io) {
  var quota = ENT_CFG.quotaBytes || ensurePartState().vfsSizeMiB * MiB;
  io.write('Disk quotas for user ' + sess.user + ':\n');
  io.write('  used:  ' + fmtSize(usedBytes()) + ' (' + usedBytes() + ' bytes)\n');
  io.write('  quota: ' + fmtSize(quota) + ' (' + quota + ' bytes)\n');
  io.write('  avail: ' + fmtSize(Math.max(0, quota - usedBytes())) + '\n');
  return 0;
};
PROGRAMS['backup'] = async function (args, sess, io) {
  if (args.indexOf('--help') >= 0) {
    io.write('usage: backup [file]  write encrypted backup archive\n');
    return 0;
  }
  if (!entRequireRoot(sess, io, 'backup')) return 1;
  await flushRoot();
  var archive = {
    magic: 'MKENT-BACKUP-1', createdAt: entNow(),
    header: ENT.header,
    ptr: { slot: ENT.stateSlot, generation: ENT.generation },
    stateA: await entMetaGet('stateA'), stateB: await entMetaGet('stateB')
  };
  var path = args[0] || ('/root/mousekernel-backup-' +
    new Date().toISOString().slice(0, 10) + '.mkent');
  ENT.bypass++;
  try {
    if (!vfsWrite(path, JSON.stringify(archive), sess.cwd)) {
      io.writeErr('backup: cannot write ' + path + '\n'); return 1;
    }
  } finally { ENT.bypass--; }
  audit('backup', path);
  io.write('backup written: ' + path + ' (encrypted; restore needs the ' +
    'volume password or recovery key)\n');
  return 0;
};
PROGRAMS['restore'] = async function (args, sess, io) {
  if (args.indexOf('--help') >= 0 || !args[0]) {
    io.write('usage: restore <file>  import encrypted backup, then lock\n');
    return args[0] ? 0 : 1;
  }
  if (!entRequireRoot(sess, io, 'restore')) return 1;
  var data = vfsRead(args[0], sess.cwd);
  if (data == null) {
    io.writeErr('restore: ' + args[0] + ': No such file\n'); return 1;
  }
  var archive;
  try { archive = JSON.parse(dec(data)); }
  catch (e) { io.writeErr('restore: not a backup archive\n'); return 1; }
  if (archive.magic !== 'MKENT-BACKUP-1' || !archive.header) {
    io.writeErr('restore: not a MouseKernel enterprise backup\n'); return 1;
  }
  await entMetaPut('luksHeader', JSON.stringify(archive.header));
  if (archive.stateA) await entMetaPut('stateA', archive.stateA);
  if (archive.stateB) await entMetaPut('stateB', archive.stateB);
  if (archive.ptr) await entMetaPut('statePtr', JSON.stringify(archive.ptr));
  ENT.header = archive.header;
  audit('restore', args[0]);
  io.write('backup imported; locking. Unlock with the backup password.\n');
  await entLock('restore');
  return 0;
};

/* ---- fsck --vfs: real metadata check/repair ---- */
(function () {
  var origFsck = PROGRAMS['fsck'];
  PROGRAMS['fsck'] = async function (args, sess, io) {
    var vfsMode = args.indexOf('--vfs') >= 0 ||
      args.some(function (a) { return a === '/'; });
    if (!vfsMode) return origFsck(args, sess, io);
    var repair = args.some(function (a) {
      return a === '-y' || a === '-a' || a === '--repair';
    });
    var problems = 0, fixed = 0;
    var paths = Array.from(vfs.keys()).sort();
    paths.forEach(function (p) {
      var n = vfs.get(p);
      if (p !== '/' && !vfs.get(parentPath(p))) {
        problems++;
        io.write('fsck: orphan ' + p + ' (missing parent)\n');
        if (repair) {
          var cur = '';
          parentPath(p).split('/').filter(Boolean).forEach(function (seg) {
            cur += '/' + seg;
            if (!vfs.get(cur)) vfs.set(cur, node('dir', '', 0o755));
          });
          fixed++;
        }
      }
      if (n.mode == null || n.mode < 0 || n.mode > 0o7777) {
        problems++;
        io.write('fsck: bad mode on ' + p + '\n');
        if (repair) { n.mode = n.type === 'dir' ? 0o755 : 0o644; fixed++; }
      }
      if (n.type === 'link') {
        var target = entResolveLink(p);
        if (!vfs.get(target)) {
          problems++;
          io.write('fsck: dangling link ' + p + ' -> ' + n.content + '\n');
        }
      }
      if (n.type === 'file' && n.content == null) {
        problems++;
        io.write('fsck: null content on ' + p + '\n');
        if (repair) { n.content = ''; fixed++; }
      }
    });
    io.write('fsck: ' + paths.length + ' nodes checked, ' + problems +
      ' problem(s)' + (repair ? ', ' + fixed + ' repaired' : '') + '\n');
    if (repair && fixed) scheduleRootSave();
    return problems && !repair ? 1 : 0;
  };
})();

/* Register /bin program aliases for builtin-backed commands so PATH
 * lookup and ls /bin agree. */
(function () {
  BIN_PROGRAMS.concat(SBIN_PROGRAMS).forEach(function (name) {
    if (!PROGRAMS[name] && BUILTINS[name]) {
      PROGRAMS[name] = function (args, sess, io) {
        if (args.indexOf('--help') >= 0) {
          io.write('usage: ' + name + ' [options] [args...] ' +
            '(see `help`)\n');
          return 0;
        }
        return BUILTINS[name](args, sess, io);
      };
    }
  });
})();

/* ---- TTY login / setup flow ---- */
function entTtyShowLogin() {
  if (!terminal) return;
  if (!ENT.setupDone) {
    ENT.ttyStage = 'setup-user';
    terminal.write('MouseKernel enterprise first-boot setup\n');
    terminal.write('Create the administrator account. The volume is ' +
      'encrypted with this password.\n');
  } else if (ENT.locked) {
    ENT.ttyStage = 'login-user';
  } else {
    ENT.ttyStage = null;
  }
  terminal.busy = false;
  terminal.input = '';
  terminal.render();
}
var _entOrigPrompt = Terminal.prototype.prompt;
Terminal.prototype.prompt = function () {
  if (ENT.ttyStage === 'setup-user') return 'admin username: ';
  if (ENT.ttyStage === 'setup-pass') return 'new password: ';
  if (ENT.ttyStage === 'setup-pass2') return 'retype password: ';
  if (ENT.ttyStage === 'login-user') {
    return ENT_CFG.hostname + ' login: ';
  }
  if (ENT.ttyStage === 'login-pass') return 'Password: ';
  if (this.multiline) return '> ';
  var user = session ? session.user : 'root';
  var cwd = session ? session.cwd : '/';
  var home = session && session.vars ? session.vars.HOME : '/root';
  var shown = cwd === home ? '~'
    : (cwd.indexOf(home + '/') === 0 ? '~' + cwd.slice(home.length) : cwd);
  return user + '@' + ENT_CFG.hostname + ':' + shown +
    (session && session.uid === 0 ? ' # ' : ' $ ');
};
Terminal.prototype.render = function () {
  var shown = this.input;
  if (ENT.ttyStage === 'login-pass' || ENT.ttyStage === 'setup-pass' ||
      ENT.ttyStage === 'setup-pass2') {
    shown = '';
  }
  this.pre.textContent = this.scrollback +
    (this.busy ? '' : this.prompt() + shown);
  if (this.pre.scrollTop !== undefined) this.pre.scrollTop = 1e9;
};
var _entOrigRunLine = Terminal.prototype.runLine;
Terminal.prototype.runLine = async function (src) {
  entTouch();
  if (!ENT.ttyStage) {
    entCheckTimeout();
    if (ENT.locked) { entTtyShowLogin(); return; }
    return _entOrigRunLine.call(this, src);
  }
  var stage = ENT.ttyStage;
  var value = src.trim();
  this.busy = true;
  try {
    if (stage === 'setup-user') {
      ENT.ttyUser = value || 'admin';
      ENT.ttyStage = 'setup-pass';
    } else if (stage === 'setup-pass') {
      ENT.ttyPass1 = src;
      ENT.ttyStage = 'setup-pass2';
    } else if (stage === 'setup-pass2') {
      if (src !== ENT.ttyPass1) {
        this.write('passwords do not match; try again\n');
        ENT.ttyStage = 'setup-pass';
      } else {
        var res = await entSetup({ username: ENT.ttyUser, password: src });
        ENT.ttyPass1 = '';
        ENT.ttyStage = null;
        this.write('setup complete. Recovery key (shown once, store it ' +
          'safely):\n  ' + res.recoveryKey + '\n');
        this.write(MOTD);
      }
    } else if (stage === 'login-user') {
      ENT.ttyUser = value;
      ENT.ttyStage = 'login-pass';
    } else if (stage === 'login-pass') {
      try {
        await entUnlock(src, ENT.ttyUser || undefined);
        ENT.ttyStage = null;
        this.write(MOTD);
      } catch (e) {
        this.write('Login incorrect\n');
        ENT.ttyStage = 'login-user';
      }
    }
  } catch (e) {
    this.write('setup failed: ' + (e && e.message ? e.message : e) + '\n');
    ENT.ttyStage = ENT.setupDone ? 'login-user' : 'setup-user';
  }
  this.busy = false;
  this.input = '';
  this.render();
};

/* Boot wrapper: enterprise system files + login gate. */
var _entOrigBoot = boot;
boot = function () {
  if (!ENT.locked && ENT.setupDone) {
    /* reboot while unlocked: keep the decrypted VFS and session */
    entEnsureSystemFiles();
    if (terminal) {
      terminal.clear();
      terminal.write(bootLog());
      terminal.write(MOTD);
      ENT.ttyStage = null;
      terminal.busy = false;
      terminal.input = '';
      terminal.multiline = '';
      terminal.render();
    }
    return;
  }
  _entOrigBoot();
  entEnsureSystemFiles();
  if (!ENT.user && !ENT.locked && ENT.plainState) {
    session = newSession(ENT.user);
  }
  if (terminal) {
    terminal.clear();
    terminal.write(bootLog());
    if (!ENT.locked && ENT.setupDone) {
      terminal.write(MOTD);
      ENT.ttyStage = null;
    } else {
      entTtyShowLogin();
    }
    terminal.busy = false;
    terminal.input = '';
    terminal.multiline = '';
    terminal.render();
  }
};

/* Plaintext snapshot overlay must never run in enterprise mode. */
function overlayRootSnapshot() {}

/* TTY key handling: password masking in scrollback/history,
 * Ctrl+A/E/U/K/W line editing, Tab completion. */
var _entOrigOnKey = Terminal.prototype.onKey;
Terminal.prototype.onKey = function (ev) {
  var key = ev.key;
  var pwStage = ENT.ttyStage === 'login-pass' ||
    ENT.ttyStage === 'setup-pass' || ENT.ttyStage === 'setup-pass2';
  if (!this.busy && !this.waiters.length) {
    if (key === 'Enter' && pwStage) {
      if (ev.preventDefault) ev.preventDefault();
      var line = this.input;
      this.write(this.prompt() + '\n');
      this.input = '';
      this.runLine(line);
      return;
    }
    if (ev.ctrlKey && key && key.length === 1) {
      var k = key.toLowerCase();
      if (k === 'a' || k === 'e') {
        if (ev.preventDefault) ev.preventDefault();
        return; /* cursor is always at end in this line editor */
      }
      if (k === 'u') { this.input = ''; this.render(); return; }
      if (k === 'w') {
        this.input = this.input.replace(/\s*\S+\s*$/, '');
        this.render(); return;
      }
      if (k === 'k') { this.render(); return; }
    }
    if (key === 'Tab' && !ENT.ttyStage) {
      if (ev.preventDefault) ev.preventDefault();
      var m = this.input.match(/(\S+)$/);
      if (m) {
        var word = m[1];
        var cands;
        if (word.indexOf('/') >= 0) {
          var dirPart = word.slice(0, word.lastIndexOf('/') + 1);
          var base = word.slice(word.lastIndexOf('/') + 1);
          var names = vfsList(normPath(dirPart, session.cwd)) || [];
          cands = names.filter(function (n) {
            return n.indexOf(base) === 0;
          }).map(function (n) { return dirPart + n; });
        } else {
          cands = BIN_PROGRAMS.concat(SBIN_PROGRAMS).filter(function (n) {
            return n.indexOf(word) === 0;
          });
        }
        if (cands.length === 1) {
          this.input = this.input.slice(0, this.input.length - word.length) +
            cands[0] + ' ';
        } else if (cands.length > 1) {
          this.write(this.prompt() + this.input + '\n' +
            cands.join('  ') + '\n');
        }
      }
      this.render();
      return;
    }
  }
  return _entOrigOnKey.call(this, ev);
};

var Unionx = {
  version: VERSION,
  kernelRelease: KERNEL_RELEASE,
  name: 'mousekernel-enterprise',
  edition: 'enterprise',
  rootMode: ROOT_MODE,
  serial: serial,
  enterprise: { status: entStatus, config: ENT_CFG },
  setup: entSetup,
  unlock: entUnlock,
  lock: entLock,
  get locked() { return ENT.locked; },
  get user() { return ENT.user ? ENT.user.name : null; },
  sync: async function () {
    await start(MODE === 'manual' ? 'headless' : MODE);
    return flushRoot();
  },
  ready: readyPromise,
  get mode() { return MODE; },
  get terminal() { return terminal; },
  programs: BIN_PROGRAMS.slice(),
  sbinPrograms: SBIN_PROGRAMS.slice(),
  start: start,
  reboot: async function () {
    await start(MODE === 'manual' ? 'headless' : MODE);
    return reboot();
  },
  exec: execCapture,
  fs: {
    readText: async function (path) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (ENT.locked) throw new Error('locked: login required');
      var data = vfsRead(path, session.cwd);
      if (data == null) throw new Error('ENOENT: ' + path);
      return dec(data);
    },
    writeText: async function (path, text) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (ENT.locked) throw new Error('locked: login required');
      if (!vfsWrite(path, String(text), session.cwd)) {
        throw new Error('cannot write: ' + path);
      }
      return true;
    },
    readFile: async function (path) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (ENT.locked) throw new Error('locked: login required');
      var data = vfsRead(path, session.cwd);
      if (data == null) throw new Error('ENOENT: ' + path);
      return data;
    },
    writeFile: async function (path, data) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (ENT.locked) throw new Error('locked: login required');
      if (!vfsWrite(path, data, session.cwd)) {
        throw new Error('cannot write: ' + path);
      }
      return true;
    },
    list: async function (path) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (ENT.locked) throw new Error('locked: login required');
      var names = vfsList(path || '/', session.cwd);
      if (!names) throw new Error('ENOTDIR: ' + path);
      return names;
    },
    stat: async function (path) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (ENT.locked) throw new Error('locked: login required');
      var st = vfsStat(path, session.cwd);
      if (!st) throw new Error('ENOENT: ' + path);
      return st;
    },
    exists: async function (path) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (ENT.locked) throw new Error('locked: login required');
      return !!vfsStat(path, session.cwd);
    },
    mkdir: async function (path) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (ENT.locked) throw new Error('locked: login required');
      if (!vfsMkdir(path, session.cwd)) throw new Error('cannot mkdir: ' + path);
      return true;
    },
    rm: async function (path, opts) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (ENT.locked) throw new Error('locked: login required');
      if (!vfsRemove(path, session.cwd, !!(opts && opts.recursive))) {
        throw new Error('cannot remove: ' + path);
      }
      return true;
    },
    sync: async function () {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (ENT.locked) throw new Error('locked: login required');
      return flushRoot();
    },
    flush: async function () {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (ENT.locked) throw new Error('locked: login required');
      return flushRoot();
    }
  },
  uploadTo: async function (files, dir) {
    await start(MODE === 'manual' ? 'headless' : MODE);
    return saveUploadedFiles(files, dir || session.cwd, session);
  },
  upload: async function (files) {
    await start(MODE === 'manual' ? 'headless' : MODE);
    var list = Array.prototype.slice.call(files || []);
    var names = [];
    for (var i = 0; i < list.length; i++) {
      var f = list[i];
      var data;
      if (f && typeof f.arrayBuffer === 'function') {
        data = new Uint8Array(await f.arrayBuffer());
      } else if (f && f.data !== undefined) data = f.data;
      else if (f && f.content !== undefined) data = f.content;
      else data = f;
      names.push(storeDropped((f && f.name) || 'file', data));
    }
    return names;
  },
  download: async function (path, opts) {
    await start(MODE === 'manual' ? 'headless' : MODE);
    var data = vfsRead(path, session.cwd);
    if (data == null) throw new Error('ENOENT: ' + path);
    if (opts && opts.save) downloadToBrowser(path, session);
    if (typeof Blob !== 'undefined') {
      return new Blob([data], { type: 'application/octet-stream' });
    }
    return data;
  },
  dropped: function () { return Array.from(dropped.keys()).sort(); }
};
/* aliases kept from the Unionx API surface */
Unionx.fs.readdir = Unionx.fs.list;
Unionx.fs.remove = Unionx.fs.rm;

global.Unionx = Unionx;
if (typeof module !== 'undefined' && module.exports) module.exports = Unionx;

if (MODE !== 'manual') {
  /* headless or tty: boot now (tty waits for body if needed) */
  if (MODE === 'tty' && typeof document !== 'undefined' && !document.body &&
      document.addEventListener) {
    document.addEventListener('DOMContentLoaded', function () { start('tty'); });
  } else {
    start(MODE);
  }
}
})(typeof window !== 'undefined' ? window : globalThis);
