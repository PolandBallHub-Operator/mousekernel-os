/*!
 * mousekernel 1.1.0 — kernel release 7.3.10-mouse
 * A single-file JavaScript runtime trimmed to the functional surface of
 * the Linux 7.3.10dope embedded in DopeOS: one virtual CPU, ~97 MiB RAM,
 * 1280x800 framebuffer/tty, no networking,
 * no /sys, no modules, no pkg. /bin is the DopeOS set minus doom,
 * dopesay and trainer, plus the vfs/partition tools kept from UnionX
 * POSIX+ on request (a deliberate deviation: DopeOS has no block
 * devices, mousekernel keeps /dev/vda, fdisk/parted/mkfs and friends).
 *
 * This is NOT real Linux and NOT ARM64 emulation. It does not run
 * AArch64 ELF binaries. The equivalence is the functional surface
 * (boot straight to a root shell, command set, filesystem shape),
 * not binary compatibility.
 *
 * The page API intentionally keeps the Unionx names for compatibility:
 *   <script src="mousekernel.js" data-mode="headless|tty|manual"
 *           data-root="persistent|volatile"></script>
 *   await Unionx.ready;
 *   const r = await Unionx.exec('ls /bin');   // { stdout, stderr, code, ok }
 *   await Unionx.fs.writeText('/tmp/a.txt', 'hi');
 *   await Unionx.upload(fileInput.files);     // -> dropped store, then `get`
 *   Unionx.version; Unionx.kernelRelease;     // '1.1.0' / '7.3.10-mouse'
 *   Unionx.rootMode;                          // 'persistent' | 'volatile'
 *   await Unionx.serial.exec('ls /bin');      // serial console (ttyAMA0)
 *
 * Modes: headless (default, no DOM), tty (1280x800 logical console),
 * manual (call Unionx.start() yourself). window.UnionxConfig may set
 * { mode, cmdline, screen, root, volatile } before load.
 *
 * Root persistence (load-time argument, default persistent):
 *   UnionxConfig = { root: 'persistent' }   (default; VFS survives boots)
 *   UnionxConfig = { root: 'volatile' }     (initramfs-like, resets)
 *   UnionxConfig = { volatile: true|false } (equivalent spelling)
 *   <script data-root="persistent|volatile"> / data-volatile
 * Persistent root is stored in IndexedDB; /proc, /dev and /tmp are
 * always regenerated, system programs are refreshed to this version,
 * and user files / custom #!/bin/js commands / /etc edits are kept.
 * Dropped files and partition state persist in IndexedDB as before;
 * `vfs expand 2G` grows the root partition and df reflects it.
 *
 * Custom commands: an executable file starting with #!/bin/js runs as
 * a JavaScript command with a ctx API (ctx.argv, ctx.stdout.write,
 * ctx.fs, ...). `upload [dir]` / `download <file>` move files between
 * the browser and the VFS. Serial: Unionx.serial.exec/write/onData
 * and postMessage { type:'mouse-serial', id, command }.
 */
(function (global) {
'use strict';

/* ------------------------------------------------------------------ */
/* Constants                                                          */
/* ------------------------------------------------------------------ */
var VERSION = '1.1.0';
var KERNEL_RELEASE = '7.3.10-mouse';
var KERNEL_VERSION = 'MouseKernel version ' + KERNEL_RELEASE +
  ' (mouse@mousekernel) (JavaScript runtime, not Linux) #1 SMP PREEMPT';
var RAM_BYTES = 97 * 1024 * 1024;              /* ~97 MiB, as DopeOS */
var SCREEN_W = 1280, SCREEN_H = 800;
var DEFAULT_CMDLINE = 'console=ttyAMA0 panic=-1 -- exec /bin/sh';
/* /bin: DopeOS set minus doom/dopesay/trainer (removed on request),
 * plus vfs and partition tools kept from UnionX POSIX+ (deliberate
 * deviation from 7.3.10dope, which has no block devices). */
var BIN_PROGRAMS = ['banner','cat','drums','edit','fortune','get','hexdump',
  'life','ls','piano','plasma','polyglot','rec','sh','snake','top',
  'triangle','upload','download','vfs','lsblk','blkid','mount','umount',
  'df','du'];
var SBIN_PROGRAMS = ['fdisk','parted','mkfs','mkfs.ext4','mkfs.vfat',
  'mkfs.idbfs','fsck'];
var MOTD = '\n' +
'  ###################################\n' +
'  #                                 #\n' +
'  #  Welcome to mousekernel         #\n' +
'  #  7.3.10-mouse  <:3)~            #\n' +
'  #                                 #\n' +
'  ###################################\n\n';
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
      var req = indexedDB.open('mousekernel', 1);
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
    '#!/bin/mouse-js\n// mousekernel /init: mount proc/devtmpfs/tmpfs,\n' +
    '// print motd, exec /bin/sh as root. No login, no services.\n', 0o755);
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
    'PRETTY_NAME="mousekernel 7.3.10-mouse"\nVERSION_ID="7.3.10-mouse"\n');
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
    '#!/bin/mouse-js\n// mousekernel /init: mount proc/devtmpfs/tmpfs,\n' +
    '// print motd, exec /bin/sh as root. No login, no services.\n', 0o755);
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
    'PRETTY_NAME="mousekernel 7.3.10-mouse"\nVERSION_ID="7.3.10-mouse"\n');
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
  var fs = ctxFs(sess);
  fs.readdir = fs.list; fs.remove = fs.rm;
  var ctx = {
    argv: argv,
    args: argv.slice(1),
    get cwd() { return sess.cwd; },
    set cwd(v) { sess.cwd = normPath(v, sess.cwd); sess.vars.PWD = sess.cwd; },
    env: sess.vars,
    stdin: io.stdin || '',
    stdout: { write: function (s) { io.write(String(s)); } },
    stderr: { write: function (s) { io.writeErr(String(s)); } },
    write: function (s) { io.write(String(s)); },
    fs: fs,
    os: Unionx,
    Unionx: Unionx,
    exec: function (cmd) { return execCapture(cmd); },
    readStdin: async function () { return io.stdin || ''; }
  };
  var proc = { pid: nextPid++, ppid: 2, name: baseName(path), start: nowSec() };
  processes.push(proc);
  try {
    var fn = new Function('ctx', 'argv', 'Unionx', 'console',
      'return (async function () {\n' + src + '\n})();');
    var result = await fn(ctx, argv, Unionx,
      typeof console !== 'undefined' ? console : undefined);
    if (typeof result === 'number') return result;
    if (result === false) return 1;
    return 0;
  } catch (e) {
    if (e instanceof FlowSignal) throw e;
    io.writeErr(baseName(path) + ': ' +
      (e && e.message ? e.message : String(e)) + '\n');
    return 1;
  } finally {
    processes = processes.filter(function (x) { return x !== proc; });
  }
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
          '(mousekernel runs no ELF; only #!/bin/js scripts)\n');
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
          '(mousekernel runs no ELF; only #!/bin/js scripts)\n');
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
'<program> [word]   start a program, such as ls, cat or snake\n' +
'\n' +
'edit <file>        change a file: Ctrl+S saves, Ctrl+Q ends\n' +
'hexdump -C <file>  its bytes\n' +
'top                processes and memory\n' +
'drums              what a MIDI drum kit plays\n' +
'piano              play on the keyboard, Esc ends\n' +
'life, snake, plasma, fortune: try `fortune`\n' +
'upload [dir]       pick browser file(s) into the VFS; download <file> saves one out\n' +
'#!/bin/js          executable JS files run as commands (chmod +x, put in /bin)\n' +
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
        fstype: 'idbfs', label: 'mousekernel', uuid: 'MOUSE-0001',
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
var FORTUNES = [
  'A small kernel, honestly trimmed, boots faster than a big lie.',
  'The mouse that fits in 4 MB does not need a network cable.',
  '<:3)~  -- the mouse was here.',
  'No /sys, no problem: what is not there cannot break.',
  'A persistent root remembers; a volatile root forgives.',
  'One CPU is enough if the shell is honest.',
  'Expand the partition, not the scope.',
  'fortune favors the trimmed.'
];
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
    io.write('Dope Shell (mousekernel) — type `help`\n');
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
  'fortune': function (args, sess, io) {
    io.write(FORTUNES[Math.floor(Math.random() * FORTUNES.length)] + '\n');
    return 0;
  },
  'banner': function (args, sess, io) {
    var text = (args.join(' ') || 'mouse').toUpperCase();
    io.write(bannerText(text));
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
  'polyglot': function (args, sess, io) {
    var file = args.filter(function (a) { return a[0] !== '-'; })[0];
    if (!file) {
      io.write(
'mousekernel.js is one JavaScript file, not a polyglot.\n' +
'It boots a trimmed JS runtime (7.3.10-mouse), root ' + ROOT_MODE + ',\n' +
'a /bin of ' + BIN_PROGRAMS.length + ' programs, /sbin partition tools,\n' +
'and a dropped-file store outside the root (see `get`).\n' +
'\n' +
'DopeOS, which this surface is trimmed to match, is a polyglot:\n' +
'  .png   a picture (viewers skip the chunks that carry the rest)\n' +
'  .html  a page: the loader in a PNG text chunk starts the VM\n' +
'  .zip   an archive, read from its end record\n' +
'  .iso   ISO 9660, described from byte 32768 on\n' +
'  .dmg   UDIF, read from the last 512 bytes ("koly")\n' +
'Try `polyglot <file>` on a dropped file to see what it also is.\n');
      return 0;
    }
    var data = vfsRead(file, sess.cwd);
    if (data == null && dropped.has(file.split('/').pop())) {
      data = dropped.get(file.split('/').pop());
    }
    if (data == null) { io.writeErr('polyglot: ' + file + ': No such file\n'); return 1; }
    io.write(describePolyglot(file, data));
    return 0;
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
  var perms = (st.type === 'dir' ? 'd' : '-') +
    [0o400,0o200,0o100,0o040,0o020,0o010,0o004,0o002,0o001].map(function (bit, i) {
      return (st.mode & bit) ? 'rwxrwxrwx'[i] : '-';
    }).join('');
  var d = new Date(st.mtime || bootTime);
  var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  var date = months[d.getMonth()] + ' ' + String(d.getDate()).padStart(2, ' ') +
    ' ' + String(d.getHours()).padStart(2, '0') + ':' +
    String(d.getMinutes()).padStart(2, '0');
  return perms + ' 1 root root ' +
    String(human ? fmtSize(st.size) : st.size).padStart(8) + ' ' +
    date + ' ' + name + (st.type === 'dir' ? '/' : '') + '\n';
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
function describePolyglot(name, data) {
  var kinds = [];
  function has(bytes, off) {
    off = off || 0;
    for (var i = 0; i < bytes.length; i++) if (data[off + i] !== bytes[i]) return false;
    return true;
  }
  if (has([0x89,0x50,0x4e,0x47])) kinds.push('PNG picture');
  if (has([0x47,0x49,0x46,0x38])) kinds.push('GIF picture');
  var text = dec(data.slice(0, 4096));
  if (/<(meta|html|script|canvas)/i.test(text)) kinds.push('HTML page');
  /* ZIP end record near the end */
  for (var i = data.length - 22; i >= 0 && i > data.length - 70000; i--) {
    if (data[i] === 0x50 && data[i + 1] === 0x4b && data[i + 2] === 0x05 && data[i + 3] === 0x06) {
      kinds.push('ZIP archive (end record at ' + i + ')');
      break;
    }
  }
  if (data.length > 32768 + 6 && dec(data.slice(32769, 32774)) === 'CD001') {
    kinds.push('ISO 9660 disc image');
  }
  if (data.length >= 512 && dec(data.slice(data.length - 512, data.length - 508)) === 'koly') {
    kinds.push('macOS UDIF disk image (.dmg)');
  }
  var magic = dec(data.slice(0, 4));
  if (magic === 'IWAD' || magic === 'PWAD') kinds.push(magic + ' (game data)');
  if (has([0x7f,0x45,0x4c,0x46])) kinds.push('ELF executable (mousekernel cannot run it)');
  if (!kinds.length) kinds.push('one kind of file, as far as I can tell');
  return name + ': ' + data.length + ' bytes\n' +
    kinds.map(function (k) { return '  also: ' + k; }).join('\n') + '\n';
}
var BANNER_FONT = {
  A:[' ### ','#   #','#####','#   #','#   #'], B:['#### ','#   #','#### ','#   #','#### '],
  C:[' ####','#    ','#    ','#    ',' ####'], D:['#### ','#   #','#   #','#   #','#### '],
  E:['#####','#    ','#### ','#    ','#####'], F:['#####','#    ','#### ','#    ','#    '],
  G:[' ####','#    ','#  ##','#   #',' ####'], H:['#   #','#   #','#####','#   #','#   #'],
  I:['#####','  #  ','  #  ','  #  ','#####'], J:['#####','    #','    #','#   #',' ### '],
  K:['#   #','#  # ','###  ','#  # ','#   #'], L:['#    ','#    ','#    ','#    ','#####'],
  M:['#   #','## ##','# # #','#   #','#   #'], N:['#   #','##  #','# # #','#  ##','#   #'],
  O:[' ### ','#   #','#   #','#   #',' ### '], P:['#### ','#   #','#### ','#    ','#    '],
  Q:[' ### ','#   #','# # #','#  # ',' ## #'], R:['#### ','#   #','#### ','#  # ','#   #'],
  S:[' ####','#    ',' ### ','    #','#### '], T:['#####','  #  ','  #  ','  #  ','  #  '],
  U:['#   #','#   #','#   #','#   #',' ### '], V:['#   #','#   #','#   #',' # # ','  #  '],
  W:['#   #','#   #','# # #','## ##','#   #'], X:['#   #',' # # ','  #  ',' # # ','#   #'],
  Y:['#   #',' # # ','  #  ','  #  ','  #  '], Z:['#####','   # ','  #  ',' #   ','#####'],
  '0':[' ### ','#  ##','# # #','##  #',' ### '], '1':['  #  ',' ##  ','  #  ','  #  ','#####'],
  '2':[' ### ','#   #','  ## ',' #   ','#####'], '3':['#### ','    #',' ### ','    #','#### '],
  '4':['   # ','  ## ',' # # ','#####','   # '], '5':['#####','#    ','#### ','    #','#### '],
  '6':[' ### ','#    ','#### ','#   #',' ### '], '7':['#####','    #','   # ','  #  ','  #  '],
  '8':[' ### ','#   #',' ### ','#   #',' ### '], '9':[' ### ','#   #',' ####','    #',' ### '],
  ' ':['     ','     ','     ','     ','     '], '-':['     ','     ','#####','     ','     '],
  '.':['     ','     ','     ','     ','  #  '], '!':['  #  ','  #  ','  #  ','     ','  #  ']
};
function bannerText(text) {
  var rows = ['','','','',''];
  text.split('').forEach(function (ch) {
    var glyph = BANNER_FONT[ch] || BANNER_FONT[' '];
    for (var r = 0; r < 5; r++) rows[r] += glyph[r] + ' ';
  });
  return rows.join('\n') + '\n';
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
function ensureAudio() {
  if (audioCtx) return audioCtx;
  var AC = global.AudioContext || global.webkitAudioContext;
  if (!AC) return null;
  try { audioCtx = new AC(); } catch (e) { return null; }
  return audioCtx;
}
function tone(freq, durMs, type, gainVal) {
  var ctx = ensureAudio();
  if (!ctx) return false;
  if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
  var osc = ctx.createOscillator(), gain = ctx.createGain();
  osc.type = type || 'sine';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(gainVal || 0.15, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + durMs / 1000);
  osc.connect(gain); gain.connect(ctx.destination);
  osc.start(); osc.stop(ctx.currentTime + durMs / 1000);
  return true;
}
function noiseBurst(durMs, filterFreq) {
  var ctx = ensureAudio();
  if (!ctx) return false;
  var len = Math.floor(ctx.sampleRate * durMs / 1000);
  var buf = ctx.createBuffer(1, len, ctx.sampleRate);
  var data = buf.getChannelData(0);
  for (var i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
  var src = ctx.createBufferSource(); src.buffer = buf;
  var filter = ctx.createBiquadFilter();
  filter.type = 'bandpass'; filter.frequency.value = filterFreq || 1800;
  var gain = ctx.createGain(); gain.gain.value = 0.25;
  src.connect(filter); filter.connect(gain); gain.connect(ctx.destination);
  src.start();
  return true;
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
PROGRAMS['snake'] = async function (args, sess, io) {
  var W = 32, H = 16;
  var snake = [[8, 8], [7, 8], [6, 8]], dir = [1, 0], food = [20, 8], score = 0;
  function frame() {
    var grid = [];
    for (var y = 0; y < H; y++) {
      var row = '';
      for (var x = 0; x < W; x++) {
        var ch = ' ';
        if (x === food[0] && y === food[1]) ch = '*';
        snake.forEach(function (s, i) { if (s[0] === x && s[1] === y) ch = i ? 'o' : '@'; });
        row += ch;
      }
      grid.push('|' + row + '|');
    }
    return 'snake  score ' + score + '  (wasd/arrows, q quits)\n' +
      '+' + '-'.repeat(W) + '+\n' + grid.join('\n') + '\n+' + '-'.repeat(W) + '+\n';
  }
  function step() {
    var head = [snake[0][0] + dir[0], snake[0][1] + dir[1]];
    if (head[0] < 0 || head[1] < 0 || head[0] >= W || head[1] >= H ||
        snake.some(function (s) { return s[0] === head[0] && s[1] === head[1]; })) {
      return false;
    }
    snake.unshift(head);
    if (head[0] === food[0] && head[1] === food[1]) {
      score++;
      food = [Math.floor(Math.random() * W), Math.floor(Math.random() * H)];
    } else snake.pop();
    return true;
  }
  if (!io.tty || !terminal) {
    for (var i = 0; i < 5; i++) { io.write(frame()); if (!step()) break; }
    io.write('(headless demo: 5 frames. Run in tty mode to play.)\n');
    return 0;
  }
  while (true) {
    terminal.clear(); io.write(frame());
    var key = await readKey(io, 180);
    if (key === 'q' || key === '\x1b' || key === '\x03') break;
    var dirs = { w: [0,-1], s: [0,1], a: [-1,0], d: [1,0],
                 ArrowUp: [0,-1], ArrowDown: [0,1], ArrowLeft: [-1,0], ArrowRight: [1,0] };
    if (key && dirs[key] && !(dirs[key][0] === -dir[0] && dirs[key][1] === -dir[1])) dir = dirs[key];
    if (!step()) { io.write('game over, score ' + score + '\n'); break; }
  }
  return 0;
};
PROGRAMS['life'] = async function (args, sess, io) {
  var W = 48, H = 20;
  var cells = new Set();
  /* glider + blinker + random soup */
  [[2,1],[3,2],[1,3],[2,3],[3,3],[10,10],[11,10],[12,10]].forEach(function (c) {
    cells.add(c[0] + ',' + c[1]);
  });
  for (var i = 0; i < 90; i++) {
    cells.add(Math.floor(Math.random() * W) + ',' + Math.floor(Math.random() * H));
  }
  function frame(gen) {
    var out = 'life  generation ' + gen + '  (q quits)\n';
    for (var y = 0; y < H; y++) {
      var row = '';
      for (var x = 0; x < W; x++) row += cells.has(x + ',' + y) ? '#' : ' ';
      out += row + '\n';
    }
    return out;
  }
  function step() {
    var counts = {};
    cells.forEach(function (key) {
      var parts = key.split(','), x = +parts[0], y = +parts[1];
      for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        var nx = (x + dx + W) % W, ny = (y + dy + H) % H;
        counts[nx + ',' + ny] = (counts[nx + ',' + ny] || 0) + 1;
      }
    });
    var next = new Set();
    Object.keys(counts).forEach(function (key) {
      if (counts[key] === 3 || (counts[key] === 2 && cells.has(key))) next.add(key);
    });
    cells = next;
  }
  var gens = io.tty && terminal ? 0 : 5;
  for (var g = 0; ; g++) {
    if (io.tty && terminal) terminal.clear();
    io.write(frame(g));
    if (gens && g >= gens - 1) break;
    step();
    if (io.tty && terminal) {
      var key = await readKey(io, 200);
      if (key === 'q' || key === '\x1b' || key === '\x03') break;
    }
  }
  if (!io.tty) io.write('(headless demo: 5 generations.)\n');
  return 0;
};
PROGRAMS['plasma'] = async function (args, sess, io) {
  var chars = ' .:-=+*#%@';
  function frame(t) {
    var out = 'plasma (q quits)\n';
    for (var y = 0; y < 20; y++) {
      var row = '';
      for (var x = 0; x < 72; x++) {
        var v = Math.sin(x / 9 + t) + Math.sin(y / 5 + t * 1.3) +
                Math.sin((x + y) / 11 + t * 0.7);
        row += chars[Math.max(0, Math.min(chars.length - 1,
          Math.floor((v + 3) / 6 * chars.length)))];
      }
      out += row + '\n';
    }
    return out;
  }
  if (!io.tty || !terminal) {
    io.write(frame(0));
    io.write('(headless demo: 1 frame.)\n');
    return 0;
  }
  for (var t = 0; ; t += 0.25) {
    terminal.clear(); io.write(frame(t));
    var key = await readKey(io, 90);
    if (key === 'q' || key === '\x1b' || key === '\x03') break;
  }
  return 0;
};
PROGRAMS['triangle'] = async function (args, sess, io) {
  if (!io.tty || !terminal || !terminal.canvas) {
    io.write('triangle: a spinning triangle on the 1280x800 framebuffer.\n' +
      '        /\\\n       /  \\\n      /____\\\n' +
      '(headless: ASCII only. Run in tty mode for the canvas demo.)\n');
    return 0;
  }
  var canvas = terminal.canvas, ctx = canvas.getContext('2d');
  terminal.showCanvas(true);
  var angle = 0;
  while (true) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(angle);
    ctx.fillStyle = '#7ee787';
    ctx.beginPath();
    ctx.moveTo(0, -220); ctx.lineTo(200, 160); ctx.lineTo(-200, 160);
    ctx.closePath(); ctx.fill();
    ctx.restore();
    ctx.fillStyle = '#fff';
    ctx.font = '24px monospace';
    ctx.fillText('triangle — q quits', 24, 40);
    angle += 0.05;
    var key = await readKey(io, 33);
    if (key === 'q' || key === '\x1b' || key === '\x03') break;
  }
  terminal.showCanvas(false);
  return 0;
};
var PIANO_KEYS = { a: 261.63, w: 277.18, s: 293.66, e: 311.13, d: 329.63,
  f: 349.23, t: 369.99, g: 392.00, y: 415.30, h: 440.00, u: 466.16,
  j: 493.88, k: 523.25, o: 554.37, l: 587.33, p: 622.25, ';': 659.25 };
PROGRAMS['piano'] = async function (args, sess, io) {
  io.write('piano: play on the keyboard, Esc ends\n' +
    '  w e   t y u   o p\n  a s d f g h j k l ;\n');
  if (!io.tty || !terminal) {
    io.write('(headless: no keyboard. Run in tty mode.)\n');
    return 0;
  }
  while (true) {
    var key = await readKey(io, 0);
    if (key === '\x1b' || key === '\x03' || key === 'q') break;
    if (key && PIANO_KEYS[key.toLowerCase()]) {
      if (!tone(PIANO_KEYS[key.toLowerCase()], 700, 'triangle', 0.2)) {
        io.write('(no audio in this browser)\n');
        break;
      }
    }
  }
  return 0;
};
PROGRAMS['drums'] = async function (args, sess, io) {
  io.write('drums: a=kick s=snare d=hat f=tom, q quits\n');
  if (!io.tty || !terminal) {
    io.write('(headless demo: kick snare hat)\n');
    return 0;
  }
  while (true) {
    var key = await readKey(io, 0);
    if (key === 'q' || key === '\x1b' || key === '\x03') break;
    if (key === 'a') tone(60, 220, 'sine', 0.5);
    else if (key === 's') noiseBurst(140, 1800);
    else if (key === 'd') noiseBurst(50, 7000);
    else if (key === 'f') tone(140, 260, 'sine', 0.35);
  }
  return 0;
};
PROGRAMS['rec'] = async function (args, sess, io) {
  var seconds = Math.min(30, Math.max(1, parseInt(args[0], 10) || 3));
  var nav = global.navigator;
  if (!nav || !nav.mediaDevices || !nav.mediaDevices.getUserMedia ||
      typeof MediaRecorder === 'undefined') {
    io.writeErr('rec: no microphone here. It works in a browser page ' +
      'that grants mic access.\n');
    return 1;
  }
  try {
    var stream = await nav.mediaDevices.getUserMedia({ audio: true });
    var chunks = [];
    var recorder = new MediaRecorder(stream);
    recorder.ondataavailable = function (e) { chunks.push(e.data); };
    var stopped = new Promise(function (resolve) { recorder.onstop = resolve; });
    io.write('recording ' + seconds + 's...\n');
    recorder.start();
    await sleepMs(seconds * 1000);
    recorder.stop();
    await stopped;
    stream.getTracks().forEach(function (t) { t.stop(); });
    var blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
    var buf = new Uint8Array(await blob.arrayBuffer());
    storeDropped('rec.webm', buf);
    io.write('saved to the dropped store as rec.webm (' + buf.length +
      ' bytes). `get rec.webm` copies it here.\n');
    return 0;
  } catch (e) {
    io.writeErr('rec: ' + (e && e.message ? e.message : e) + '\n');
    return 1;
  }
};

async function editInteractive(file, text, sess, io) {
  var lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (!lines.length) lines = [''];
  var row = 0, col = 0;
  function render() {
    terminal.clear();
    io.write('edit ' + file + '  Ctrl+S save  Ctrl+Q quit\n');
    io.write('-'.repeat(60) + '\n');
    lines.forEach(function (line, i) {
      io.write((i === row ? '> ' : '  ') + line + '\n');
    });
    io.write('-'.repeat(60) + '\n');
    io.write('line ' + (row + 1) + '/' + lines.length + ' col ' + (col + 1) + '\n');
  }
  while (true) {
    render();
    var key = await readKey(io, 0);
    if (key === '\x11' || key === '\x03') break;          /* Ctrl+Q / Ctrl+C */
    if (key === '\x13') {                                  /* Ctrl+S */
      var out = lines.join('\n') + '\n';
      if (vfsWrite(file, out, sess.cwd)) io.write('saved\n');
      else io.writeErr('edit: cannot write ' + file + '\n');
      break;
    }
    if (key === 'ArrowUp') row = Math.max(0, row - 1);
    else if (key === 'ArrowDown') row = Math.min(lines.length - 1, row + 1);
    else if (key === 'ArrowLeft') col = Math.max(0, col - 1);
    else if (key === 'ArrowRight') col = Math.min(lines[row].length, col + 1);
    else if (key === 'Enter' || key === '\r' || key === '\n') {
      var rest = lines[row].slice(col);
      lines[row] = lines[row].slice(0, col);
      lines.splice(row + 1, 0, rest);
      row++; col = 0;
    } else if (key === 'Backspace') {
      if (col > 0) {
        lines[row] = lines[row].slice(0, col - 1) + lines[row].slice(col);
        col--;
      } else if (row > 0) {
        col = lines[row - 1].length;
        lines[row - 1] += lines[row];
        lines.splice(row, 1);
        row--;
      }
    } else if (key && key.length === 1 && key >= ' ') {
      lines[row] = lines[row].slice(0, col) + key + lines[row].slice(col);
      col++;
    }
    col = Math.min(col, lines[row].length);
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* Boot, tty, page API (Unionx-compatible names)                      */
/* ------------------------------------------------------------------ */
function bootLog() {
  var st = ensurePartState();
  return '[    0.000000] ' + KERNEL_VERSION + '\n' +
    '[    0.000000] Machine model: mousekernel (JavaScript runtime, not ARM64)\n' +
    '[    0.000000] Memory: ' + (RAM_BYTES / MiB) + ' MiB\n' +
    '[    0.000000] CPU: 1 virtual CPU\n' +
    '[    0.000000] GICv3-equivalent interrupt controller, timer at 100 Hz\n' +
    '[    0.000000] serial: PL011-equivalent console on ttyAMA0 (115200)\n' +
    '[    0.000000] simple-framebuffer: ' + SCREEN_W + 'x' + SCREEN_H + '\n' +
    '[    0.000000] virtio-mmio: input and sound only (no net, no blk-net)\n' +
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
  this.el.dataset = this.el.dataset || {};
  this.el.dataset.width = String(SCREEN_W);
  this.el.dataset.height = String(SCREEN_H);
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
  return this.multiline ? '> ' : 'root@mousekernel:' + (session ? session.cwd : '/') + ' # ';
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
    writeErr: function (s) { self.write(s); }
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

var Unionx = {
  version: VERSION,
  kernelRelease: KERNEL_RELEASE,
  name: 'mousekernel',
  rootMode: ROOT_MODE,
  serial: serial,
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
      var data = vfsRead(path, session.cwd);
      if (data == null) throw new Error('ENOENT: ' + path);
      return dec(data);
    },
    writeText: async function (path, text) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (!vfsWrite(path, String(text), session.cwd)) {
        throw new Error('cannot write: ' + path);
      }
      return true;
    },
    readFile: async function (path) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      var data = vfsRead(path, session.cwd);
      if (data == null) throw new Error('ENOENT: ' + path);
      return data;
    },
    writeFile: async function (path, data) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (!vfsWrite(path, data, session.cwd)) {
        throw new Error('cannot write: ' + path);
      }
      return true;
    },
    list: async function (path) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      var names = vfsList(path || '/', session.cwd);
      if (!names) throw new Error('ENOTDIR: ' + path);
      return names;
    },
    stat: async function (path) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      var st = vfsStat(path, session.cwd);
      if (!st) throw new Error('ENOENT: ' + path);
      return st;
    },
    exists: async function (path) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      return !!vfsStat(path, session.cwd);
    },
    mkdir: async function (path) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (!vfsMkdir(path, session.cwd)) throw new Error('cannot mkdir: ' + path);
      return true;
    },
    rm: async function (path, opts) {
      await start(MODE === 'manual' ? 'headless' : MODE);
      if (!vfsRemove(path, session.cwd, !!(opts && opts.recursive))) {
        throw new Error('cannot remove: ' + path);
      }
      return true;
    },
    sync: async function () {
      await start(MODE === 'manual' ? 'headless' : MODE);
      return flushRoot();
    },
    flush: async function () {
      await start(MODE === 'manual' ? 'headless' : MODE);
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
