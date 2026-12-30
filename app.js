// renut_nx_ultimate_installer: the page. The player chooses their disc image (lib/xiso.js) or the folder the game was
// extracted to, and the DLC packages if the port takes them; worker.js makes the Switch package from them (the shaders,
// the LZ4-packed files: lib/install.js) and sw.js serves it as a download. Everything game-specific comes from
// game.json and release/manifest.json.
// From rr6-nx-installer's and kameo-nx-installer's app.js (bejeweled3-nx-installer's, ChanseyIsTheBest;
// nfsmw-nx-installer's download flow, StevensND; GPL-3.0).
import { listXiso } from './lib/xiso.js';
import { checkGameFiles, describeProblems, optionalPaths } from './lib/game_check.js';
import { checkUpdate, updateFromPackage } from './lib/update.js';

const $ = (id) => document.getElementById(id);
const folderInput = $('folder'), isoInput = $('iso'), chosen = $('chosen'), detected = $('detected');
const dlcInput = $('dlc'), dlcFolderInput = $('dlc-folder'), dlcChosen = $('dlc-chosen'), dlcDetected = $('dlc-detected');
const revampedFolderInput = $('revamped-folder');
const revampedClear = $('revamped-clear'), revampedChosen = $('revamped-chosen'), revampedDetected = $('revamped-detected');
const updateInput = $('update'), updateFolderInput = $('update-folder'), updateChosen = $('update-chosen');
const updateDetected = $('update-detected');
const create = $('create'), cancelBtn = $('cancel'), compileBox = $('compile'), bar = $('bar'), logBox = $('log');
// no-cache (blur-nx-installer, 2026-11-19): the browser asks the server whether its copy is current, so a copy it
// cached (GitHub Pages allows 10 minutes) never meets a newer release
const manifest = fetch('./release/manifest.json', { cache: 'no-cache' }).then((r) => {
  if (!r.ok) throw new Error('this page has no release yet (no release/manifest.json), so it cannot make a package');
  return r.json();
});
const game = fetch('./game.json', { cache: 'no-cache' }).then((r) => r.json());
let entries = null;
let dlc = [];  // [{ path (under dlc/), size, file }]
let revamped = [];  // [{ path (lowercase filename), size, file }]
let revampedInvalid = false;
let dlcInvalid = false;
let update = null;  // blur-nx (2026-11-18): the title update when game.json names one: [{ path (in the update), size, file }]
let busy = false;
let downloadFrame = null;
let cancelCurrent = null;

// the texts of game.json (trusted: the port's own file, as the page's HTML is)
game.then((g) => {
  document.title = `${g.package} web installer`;
  for (const el of document.querySelectorAll('[data-game]')) el.textContent = g[el.dataset.game];
  for (const el of document.querySelectorAll('[data-text]')) el.innerHTML = g.texts?.[el.dataset.text] || '';
  if ($('dlc-step')) $('dlc-step').hidden = !g.dlc;  // a port's page may leave the DLC step out (blur-nx-installer)
  if ($('revamped-step')) $('revamped-step').hidden = !g.revamped;
  $('update-step').hidden = !g.update;
  for (const el of document.querySelectorAll('[data-update]')) el.textContent = g.update?.[el.dataset.update] || '';
  // the steps' numbers, over the ones this game shows
  let n = 0;
  for (const el of document.querySelectorAll('section:not([hidden]) h2 .n')) el.textContent = `${++n}. `;
  $('compile-row').hidden = !g.shaders;
  $('movies-row').hidden = !g.movies;
  $('audio-row').hidden = !g.audio;
  $('reencode-note').hidden = !g.movies && !g.audio;
  if (g.texts?.movies) $('movies-text').innerHTML = g.texts.movies;  // the game's figures, when game.json has them
  if (g.texts?.audio) $('audio-text').innerHTML = g.texts.audio;
  create.textContent = `Create ${g.package}.zip`;
  manifest.then((m) => { $('version').textContent = `version ${m.version}`; },
                (e) => { show('bad', e.message); });
});

function log(text, error = false) {
  const line = document.createElement('div');
  line.textContent = text;
  if (error) line.className = 'error';
  logBox.appendChild(line);
  logBox.scrollTop = logBox.scrollHeight;
}

function formatSize(bytes) {
  return bytes >= 1 << 30 ? `${(bytes / (1 << 30)).toFixed(2)} GB` : `${(bytes / (1 << 20)).toFixed(0)} MB`;
}

async function sha256(blob) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

function show(state, text, box = detected) {
  box.hidden = false;
  box.className = `detected ${state}`;
  box.textContent = text;
}

let needsUpdate = false;
game.then((g) => { needsUpdate = !!g.update; updateCreate(); });

function updateCreate() {
  create.disabled = busy || !entries || (needsUpdate && !update) || revampedInvalid || dlcInvalid;
}

// list: [{ path (in the game), size, file, offset (in a disc image) }]
async function choose(list, what) {
  entries = null;
  updateCreate();
  const g = await game;
  const total = list.reduce((n, e) => n + e.size, 0);
  chosen.textContent = `${what}: ${list.length} files, ${formatSize(total)}`;
  const xex = list.find((e) => e.path.toLowerCase() === 'default.xex');
  if (!xex) {
    show('bad', 'No default.xex: choose the folder the game disc was extracted to, or the disc image.');
    return;
  }
  show('', 'Checking default.xex...');
  const blob = xex.offset === undefined ? xex.file : xex.file.slice(xex.offset, xex.offset + xex.size);
  const hash = await sha256(blob);
  const build = (await manifest).builds.find((b) => b.xex_sha256 === hash);
  if (!build) {
    show('bad', `This default.xex is not one this release supports. Its SHA-256: ${hash}`);
    return;
  }
  // 2026-11-18: every file of the copy the release was made from (the build's "game_files"), with its size: a copy with
  // default.xex and little else (or a file cut short) is refused here, with what is missing named (lib/game_check.js).
  const problems = describeProblems(checkGameFiles(list, build.game_files, optionalPaths(g)));
  if (problems) {
    show('bad', problems);
    return;
  }
  const missing = (g.needs || []).filter((p) => !list.some((e) => new RegExp(`^(?:${p})$`, 'i').test(e.path)));
  if (missing.length) {
    show('bad', `Files are missing (${missing.map((p) => p.replace(/\\/g, '')).join(', ')}): choose the whole extracted game.`);
    return;
  }
  show('good', `${g.title} (${build.edition}), supported.`);
  entries = list;
  updateCreate();
}

// The DLC: Xbox 360 packages ("LIVE", "PIRS" or "CON "), copied whole to switch/<package>/dlc/; the game installs them.
function readBe32(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

async function inspectXboxPackage(file) {
  if (file.size < 0x1000) return null;
  const h = new Uint8Array(await file.slice(0, 0x368).arrayBuffer());
  const magic = String.fromCharCode(h[0], h[1], h[2], h[3]);
  if (magic !== 'LIVE' && magic !== 'PIRS' && magic !== 'CON ') return null;
  return { magic, contentType: readBe32(h, 0x344), titleId: readBe32(h, 0x360) };
}

async function chooseDlc(list) {
  dlc = [];
  dlcInvalid = false;
  updateCreate();
  const g = await game;
  if (!list.length) {
    dlcChosen.textContent = 'None.';
    dlcDetected.hidden = true;
    return;
  }
  const wantTid = g.revamped?.title_id ? parseInt(g.revamped.title_id, 16) >>> 0 : 0;
  const kept = [];
  let skipped = 0, wrongTitle = 0;
  for (const e of list) {
    const info = await inspectXboxPackage(e.file);
    if (!info) { skipped++; continue; }
    if (wantTid && (info.titleId !== wantTid || info.contentType !== 2)) { wrongTitle++; continue; }
    kept.push(e);
  }
  const total = kept.reduce((n, e) => n + e.size, 0);
  const extra = [];
  if (skipped) extra.push(`${skipped} other file${skipped === 1 ? '' : 's'} left out`);
  if (wrongTitle) extra.push(`${wrongTitle} non-matching package${wrongTitle === 1 ? '' : 's'} left out`);
  dlcChosen.textContent = `${kept.length} package${kept.length === 1 ? '' : 's'}, ${formatSize(total)}` +
    (extra.length ? ` (${extra.join('; ')})` : '');
  if (!kept.length) {
    show('bad', wantTid ? `No valid NCAA 14 DLC packages found (title ${g.revamped.title_id}, content type 2).` : 'None of these is an Xbox 360 package.', dlcDetected);
    dlcInvalid = true;
    updateCreate();
    return;
  }
  const oregon = kept.filter((e) => /oregon/i.test(e.path));
  if (oregon.length > 1) {
    show('bad', `Found ${oregon.length} Oregon DLC packages (${oregon.map((e) => e.path.split('/').pop()).join(', ')}): keep ONLY ONE Oregon package.`, dlcDetected);
    dlcInvalid = true;
    updateCreate();
    return;
  }
  show('good', `${kept.length} DLC package${kept.length === 1 ? '' : 's'} verified and will go to switch/${g.package}/dlc/.`, dlcDetected);
  dlc = kept;
  updateCreate();
}

// College Football Revamped: validates all 6 BGFA1.05 .ast archives AND the unpacked CFBR DLC packages
// together from a single folder (both flat or with a DLC/ subfolder).
function clearRevamped() {
  revamped = [];
  dlc = [];
  revampedInvalid = false;
  dlcInvalid = false;
  if (revampedClear) revampedClear.hidden = true;
  if (revampedChosen) revampedChosen.textContent = 'None (stock game).';
  if (revampedDetected) revampedDetected.hidden = true;
  updateCreate();
}

// Fast, zero-OOM SHA-256 fingerprint for multi-GB files: SHA-256(<uint64_le size> || first 64KB || mid 64KB || last 64KB).
async function sampleSha256(file) {
  const sz = file.size;
  const hdr = new ArrayBuffer(8);
  new DataView(hdr).setBigUint64(0, BigInt(sz), true);
  let parts;
  if (sz <= 196608) {
    parts = [hdr, await file.arrayBuffer()];
  } else {
    const mid = Math.floor(sz / 2) - 32768;
    const [a, b, c] = await Promise.all([
      file.slice(0, 65536).arrayBuffer(),
      file.slice(mid, mid + 65536).arrayBuffer(),
      file.slice(sz - 65536, sz).arrayBuffer(),
    ]);
    parts = [hdr, a, b, c];
  }
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const buf = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { buf.set(new Uint8Array(p), off); off += p.byteLength; }
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function chooseRevamped(list, what) {
  revamped = [];
  dlc = [];
  revampedInvalid = false;
  dlcInvalid = false;
  updateCreate();
  const g = await game;
  const expected = (g.revamped?.files || []).map((f) => f.toLowerCase());
  const wantTid = g.revamped?.title_id ? parseInt(g.revamped.title_id, 16) >>> 0 : 0;
  const astChecksums = g.revamped?.checksums?.ast || {};
  const dlcChecksums = g.revamped?.checksums?.dlc || {};
  const stockSizes = {};
  try {
    const b0 = (await manifest).builds?.[0]?.game_files || {};
    for (const [k, v] of Object.entries(b0)) stockSizes[k.toLowerCase()] = v;
  } catch {}
  if (!list.length || !expected.length) { clearRevamped(); return; }
  revampedClear.hidden = false;

  const astByName = new Map();
  const dlcCandidates = [];
  for (const e of list) {
    const base = e.path.split('/').pop().toLowerCase();
    if (expected.includes(base)) {
      if (!astByName.has(base)) astByName.set(base, { ...e, path: base });
    } else if (!base.endsWith('.ast') && e.size >= 0x1000) {
      dlcCandidates.push(e);
    }
  }

  const astList = [...astByName.values()];
  show('', 'Verifying Revamped .ast archives and DLC checksums (SHA-256)...', revampedDetected);

  const missing = expected.filter((name) => !astByName.has(name));
  if (missing.length) {
    revampedChosen.textContent = `${what}: ${astList.length}/${expected.length} .ast archives`;
    show('bad', `Missing Revamped archive${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}. Put all ${expected.length} Revamped .ast files and the unpacked DLC packages in one folder (or click Clear for stock).`, revampedDetected);
    revampedInvalid = true;
    updateCreate();
    return;
  }

  const badAst = [];
  let astExact = 0, astAlt = 0;
  for (const e of astList) {
    const hdr = String.fromCharCode(...new Uint8Array(await e.file.slice(0, 8).arrayBuffer()));
    if (hdr !== 'BGFA1.05') {
      badAst.push(`${e.path} (header "${hdr.replace(/[^\x20-\x7e]/g, '?')}", expected BGFA1.05)`);
      continue;
    }
    if (e.size < 1024 || e.size >= 4294967296) {
      badAst.push(`${e.path} (unexpected size ${formatSize(e.size)})`);
      continue;
    }
    if (stockSizes[e.path] && e.size === stockSizes[e.path]) {
      badAst.push(`${e.path} appears to be the stock archive, not Revamped`);
      continue;
    }
    const ref = astChecksums[e.path];
    if (ref) {
      const digest = await sampleSha256(e.file);
      if (e.size === ref.size && digest === ref.sample_sha256) astExact++;
      else astAlt++;
    }
  }
  if (badAst.length) {
    revampedChosen.textContent = `${what}: ${astList.length}/${expected.length} .ast archives`;
    show('bad', `Invalid Revamped .ast file${badAst.length === 1 ? '' : 's'}: ${badAst.join('; ')}.`, revampedDetected);
    revampedInvalid = true;
    updateCreate();
    return;
  }

  const foundDlc = [];
  const badDlc = [];
  let wrongTitle = 0, dlcExact = 0;
  for (const e of dlcCandidates) {
    const info = await inspectXboxPackage(e.file);
    if (!info) continue;
    if (wantTid && (info.titleId !== wantTid || info.contentType !== 2)) { wrongTitle++; continue; }
    const baseName = e.path.split('/').pop();
    const ref = dlcChecksums[baseName];
    if (ref) {
      const digest = await sampleSha256(e.file);
      if (e.size !== ref.size || digest !== ref.sample_sha256) {
        badDlc.push(`${baseName} (checksum/size mismatch — re-download or re-extract)`);
        continue;
      }
      dlcExact++;
    }
    const cleanPath = e.path.replace(/^dlc\//i, '');
    foundDlc.push({ ...e, path: cleanPath });
  }

  const totalBytes = astList.reduce((n, e) => n + e.size, 0) + foundDlc.reduce((n, e) => n + e.size, 0);
  revampedChosen.textContent = `${what}: ${astList.length} .ast archives + ${foundDlc.length} DLC package${foundDlc.length === 1 ? '' : 's'}, ${formatSize(totalBytes)}`;

  if (badDlc.length) {
    show('bad', `Corrupted or mismatched CFBR DLC file${badDlc.length === 1 ? '' : 's'}: ${badDlc.slice(0, 4).join('; ')}.`, revampedDetected);
    revampedInvalid = true;
    updateCreate();
    return;
  }

  if (!foundDlc.length) {
    show('bad', `Found all ${astList.length} Revamped .ast archives, but no NCAA 14 DLC packages (title ${g.revamped.title_id}) in this folder. Put the unpacked CFBR DLC packages (23 conference packs + 1 Oregon pack) in the same folder or a DLC/ subfolder so games do not hang on loading.`, revampedDetected);
    revampedInvalid = true;
    updateCreate();
    return;
  }

  const oregon = foundDlc.filter((e) => /oregon/i.test(e.path));
  if (oregon.length > 1) {
    show('bad', `Found ${oregon.length} Oregon DLC packages (${oregon.map((e) => e.path.split('/').pop()).join(', ')}): keep ONLY ONE Oregon package in the Revamped folder.`, revampedDetected);
    revampedInvalid = true;
    updateCreate();
    return;
  }

  const foundDlcNames = new Set(foundDlc.map((e) => e.path.split('/').pop()));
  const missingConf = Object.keys(dlcChecksums).filter((k) => !/oregon/i.test(k) && !foundDlcNames.has(k));
  if (missingConf.length) {
    show('bad', `Missing ${missingConf.length} CFBR DLC package${missingConf.length === 1 ? '' : 's'}: ${missingConf.slice(0, 5).join(', ')}${missingConf.length > 5 ? ', ...' : ''}.`, revampedDetected);
    revampedInvalid = true;
    updateCreate();
    return;
  }

  const astNote = astAlt ? `${astExact}/${astList.length} V21 SHA-256 matched, ${astAlt} alternate BGFA1.05 variant` : `${astExact}/${astList.length} V21 SHA-256 verified`;
  const skippedNote = wrongTitle ? `; ${wrongTitle} non-NCAA14 package${wrongTitle === 1 ? '' : 's'} ignored` : '';
  show('good', `Revamped verified: ${astList.length} .ast (${astNote}) + ${foundDlc.length} DLC (${dlcExact} SHA-256 verified${skippedNote}). Replaces stock .ast files in switch/${g.package}/game_root/ and copies DLC to switch/${g.package}/dlc/.`, revampedDetected);
  revamped = astList;
  dlc = foundDlc;
  updateCreate();
}

// blur-nx (2026-11-18): the title update (game.json "update"), as the Xbox 360 package the player has (lib/stfs.js reads
// it here) or the folder it was extracted to; checked against the release's (lib/update.js). Its default.xexp goes to
// game_root/, its other files to update/.
const readerOf = (file) => async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
const readable = (list) => list.map((e) => ({ ...e, read: readerOf(e.file) }));

// The files of a package, as Blobs the worker can take; null when the file is not an Xbox 360 package.
async function packageFiles(file) {
  const pkg = await updateFromPackage(readerOf(file), file.size);
  if (!pkg) return null;
  const out = [];
  for (const f of pkg.files) out.push({ path: f.path, size: f.size, file: new Blob([await f.read(0, f.size)]) });
  return out;
}

async function chooseUpdate(list, what) {
  update = null;
  updateCreate();
  const g = await game;
  const title = g.update?.title || 'the title update';
  const total = list.reduce((n, e) => n + e.size, 0);
  updateChosen.textContent = `${what}: ${list.length} file${list.length === 1 ? '' : 's'}, ${formatSize(total)}`;
  show('', 'Checking the update...', updateDetected);
  let problem = 'This release takes no title update.';
  for (const b of (await manifest).builds.filter((x) => x.update)) {
    problem = await checkUpdate(b, readable(list), title);
    if (!problem) break;
  }
  if (problem) {
    show('bad', problem, updateDetected);
    return;
  }
  show('good', `${title[0].toUpperCase()}${title.slice(1)}, supported: its default.xexp goes to switch/${g.package}/game_root/, ` +
       `its other files to switch/${g.package}/update/.`, updateDetected);
  update = list;
  updateCreate();
}

updateInput.addEventListener('change', async (event) => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  try {
    const files = await packageFiles(file);
    if (!files) {
      updateChosen.textContent = file.name;
      show('bad', `${file.name} is not an Xbox 360 package: choose the update's own file (a LIVE package, named like TU_...).`,
           updateDetected);
      return;
    }
    await chooseUpdate(files, file.name);
  } catch (error) {
    show('bad', `${file.name}: ${error.message}`, updateDetected);
  }
});

updateFolderInput.addEventListener('change', async (event) => {
  const files = [...event.target.files];
  event.target.value = '';
  if (!files.length) return;
  const top = files[0].webkitRelativePath.split('/')[0];
  try {
    // an extracted update: its files from the folder that holds default.xexp (the chosen one or one inside it)
    const xexp = files.find((f) => /(^|\/)default\.xexp$/i.test(f.webkitRelativePath));
    if (xexp) {
      const base = xexp.webkitRelativePath.slice(0, -'default.xexp'.length);
      const inside = files.filter((f) => f.webkitRelativePath.startsWith(base));
      await chooseUpdate(inside.map((file) => ({ path: file.webkitRelativePath.slice(base.length), size: file.size, file })), top);
      return;
    }
    // a folder with the package in it (as the console keeps it): the first package of the folder that is the update
    for (const f of files.filter((x) => x.size >= 0x1000).slice(0, 64)) {
      const inside = await packageFiles(f);
      if (inside && inside.some((x) => x.path.toLowerCase() === 'default.xexp')) {
        await chooseUpdate(inside, `${top}: ${f.name}`);
        return;
      }
    }
    updateChosen.textContent = `${top}: ${files.length} files`;
    show('bad', 'No default.xexp and no update package in this folder.', updateDetected);
  } catch (error) {
    show('bad', `${top}: ${error.message}`, updateDetected);
  }
});

dlcInput?.addEventListener('change', async (event) => {
  const files = [...event.target.files];
  event.target.value = '';
  await chooseDlc(files.map((file) => ({ path: file.name, size: file.size, file })));
});

dlcFolderInput?.addEventListener('change', async (event) => {
  const files = [...event.target.files];
  event.target.value = '';
  // the paths inside the chosen folder (its own name dropped): the game walks into subfolders of dlc/
  await chooseDlc(files.map((file) => ({ path: file.webkitRelativePath.split('/').slice(1).join('/'), size: file.size, file })));
});

revampedFolderInput?.addEventListener('change', async (event) => {
  const files = [...event.target.files];
  event.target.value = '';
  if (!files.length) return;
  const top = files[0].webkitRelativePath.split('/')[0];
  await chooseRevamped(files.map((file) => ({ path: file.webkitRelativePath.split('/').slice(1).join('/'), size: file.size, file })), top);
});

revampedClear?.addEventListener('click', () => clearRevamped());

folderInput.addEventListener('change', async (event) => {
  const files = [...event.target.files];
  event.target.value = '';
  if (!files.length) return;
  // the paths inside the chosen folder (its own name dropped)
  await choose(files.map((file) => ({ path: file.webkitRelativePath.split('/').slice(1).join('/'), size: file.size, file })),
               files[0].webkitRelativePath.split('/')[0]);
});

isoInput.addEventListener('change', async (event) => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  const read = async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
  try {
    const files = await listXiso(read, file.size);
    if (!files) {
      entries = null;
      updateCreate();
      show('bad', `${file.name} is not an Xbox 360 disc image.`);
      return;
    }
    await choose(files.map((f) => ({ path: f.path, size: f.size, file, offset: f.offset })), file.name);
  } catch (error) {
    show('bad', error.message);
  }
});

// The zip is served by sw.js as a normal browser download, streamed while it is being made.
async function downloadHelper() {
  if (!('serviceWorker' in navigator)) throw new Error('this browser cannot stream a download (no service workers)');
  await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
  const registration = await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) {
    const claimed = new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    registration.active.postMessage({ type: 'claim' });
    await claimed;
  }
  return navigator.serviceWorker.controller;
}
const helper = downloadHelper();
helper.catch(() => {});

create.addEventListener('click', async () => {
  if (!entries || busy || (needsUpdate && !update)) return;
  let controller;
  try {
    controller = await helper;
  } catch (error) {
    log(`Error: ${error.message}`, true);
    return;
  }
  const zipName = `${(await game).package}.zip`;
  busy = true;
  create.disabled = true;
  if (cancelBtn) cancelBtn.hidden = false;
  bar.hidden = false;
  bar.value = 0;
  logBox.textContent = '';
  const channel = new MessageChannel();
  const keepAlive = setInterval(() => controller.postMessage({ type: 'ping' }), 10000);
  const worker = new Worker('./worker.js', { type: 'module' });
  let activeDownloadId = null;
  const finish = () => {
    clearInterval(keepAlive);
    worker.terminate();
    cancelCurrent = null;
    if (cancelBtn) cancelBtn.hidden = true;
    busy = false;
    updateCreate();
  };
  cancelCurrent = () => {
    if (activeDownloadId) controller.postMessage({ type: 'cancel', id: activeDownloadId });
    downloadFrame?.remove();
    downloadFrame = null;
    bar.hidden = true;
    bar.value = 0;
    log('Cancelled.', true);
    finish();
  };
  worker.onmessage = async ({ data }) => {
    if (data.type === 'log') {
      log(data.text);
    } else if (data.type === 'progress') {
      bar.value = data.fraction;
    } else if (data.type === 'start') {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      activeDownloadId = id;
      const ack = new MessageChannel();
      const registered = new Promise((resolve) => (ack.port1.onmessage = resolve));
      controller.postMessage({ type: 'download', id, filename: zipName, size: null }, [channel.port2, ack.port2]);
      await registered;
      // a hidden frame opens the download: its request is a navigation, which always reaches the service worker
      downloadFrame?.remove();
      downloadFrame = document.createElement('iframe');
      downloadFrame.hidden = true;
      downloadFrame.src = `./download/${id}/${zipName}`;
      document.body.appendChild(downloadFrame);
      log(`Download started: ${zipName}, about ${formatSize(data.estimate)}. Keep this page open until it finishes.`);
    } else if (data.type === 'done') {
      bar.value = 1;
      log(`Finished in ${data.seconds} s: ${zipName} is ${formatSize(data.size)}.`);
      finish();
    } else if (data.type === 'error') {
      log(`Error: ${data.message}`, true);
      finish();
    }
  };
  worker.onerror = (event) => {
    log(`Error: ${event.message}`, true);
    finish();
  };
  // 2026-11-23: the re-encodes the page offers (game.json "movies", "audio"; vivapinata-nx-installer's, the user there:
  // "Make sure you give option for user not to rencode as well")
  const options = { movies: !!$('movies')?.checked, audio: !!$('audio')?.checked };
  worker.postMessage({ entries, dlc, revamped, update: update || [], compile: compileBox.checked, options, port: channel.port1 },
                     [channel.port1]);
});

cancelBtn?.addEventListener('click', () => cancelCurrent?.());
