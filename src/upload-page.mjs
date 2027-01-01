export const UPLOAD_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Brioi · Upload Reference Media</title>
<style>
  :root {
    --bg: #faf9f6;
    --card: #ffffff;
    --fg: #141413;
    --muted: #66635d;
    --line: #e7e4dc;
    --accent: #d9932c;
    --accent-soft: rgba(217, 147, 44, 0.12);
    --ok: #15803d;
    --ok-soft: rgba(21, 128, 61, 0.1);
    --err: #b91c1c;
    --err-soft: rgba(185, 28, 28, 0.09);
    color-scheme: light dark;
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", system-ui, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #121211;
      --card: #1b1b19;
      --fg: #f3f2ee;
      --muted: #a39f96;
      --line: #2d2c28;
      --accent: #e1a34a;
      --accent-soft: rgba(225, 163, 74, 0.16);
      --ok: #4ade80;
      --ok-soft: rgba(74, 222, 128, 0.14);
      --err: #f87171;
      --err-soft: rgba(248, 113, 113, 0.14);
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); min-height: 100vh; display: flex; justify-content: center; padding: 28px 16px 48px; }
  main { width: 100%; max-width: 620px; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  .brand { display: inline-flex; align-items: center; gap: 9px; font-weight: 650; font-size: 16px; letter-spacing: -0.01em; }
  .dot { width: 10px; height: 10px; border-radius: 99px; background: var(--accent); display: inline-block; }
  .lang-btn { border: 1px solid var(--line); background: var(--card); color: var(--fg); border-radius: 999px; padding: 4px 11px; font-size: 12px; cursor: pointer; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 22px; box-shadow: 0 2px 14px rgba(0, 0, 0, 0.03); }
  h1 { margin: 0 0 6px; font-size: 20px; line-height: 1.3; letter-spacing: -0.02em; }
  .sub { margin: 0 0 14px; color: var(--muted); font-size: 13.5px; }
  .meta-row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
  .pill { font-size: 12px; padding: 3px 10px; border-radius: 999px; background: var(--accent-soft); color: var(--fg); border: 1px solid var(--line); }
  .banner { display: none; border-radius: 12px; padding: 13px 15px; margin-bottom: 16px; font-size: 14px; }
  .banner.show { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .banner.ok { background: var(--ok-soft); border: 1px solid var(--ok); color: var(--fg); }
  .banner.err { background: var(--err-soft); border: 1px solid var(--err); color: var(--fg); }
  .banner strong { display: block; margin-bottom: 2px; }
  .drop { border: 2px dashed var(--line); border-radius: 14px; padding: 30px 18px; text-align: center; cursor: pointer; transition: border-color .15s, background .15s; background: transparent; width: 100%; color: inherit; }
  .drop:hover, .drop.over { border-color: var(--accent); background: var(--accent-soft); }
  .drop:disabled { opacity: 0.5; cursor: not-allowed; }
  .drop-title { font-weight: 600; font-size: 15px; margin-bottom: 4px; }
  .drop-hint { color: var(--muted); font-size: 12.5px; }
  .list { margin-top: 16px; display: flex; flex-direction: column; gap: 10px; }
  .item { display: grid; grid-template-columns: 52px 1fr auto; gap: 12px; align-items: center; padding: 10px 12px; border: 1px solid var(--line); border-radius: 12px; }
  .thumb { width: 52px; height: 52px; border-radius: 8px; object-fit: cover; background: rgba(128,128,128,0.12); display: flex; align-items: center; justify-content: center; font-size: 11px; color: var(--muted); overflow: hidden; }
  .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .item-name { font-weight: 550; font-size: 13.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .item-meta { color: var(--muted); font-size: 12px; margin-top: 2px; }
  .bar { height: 5px; border-radius: 99px; background: var(--line); overflow: hidden; margin-top: 6px; }
  .bar > i { display: block; height: 100%; background: var(--accent); width: 0%; transition: width .12s; }
  .bar.ok > i { background: var(--ok); width: 100%; }
  .bar.err > i { background: var(--err); width: 100%; }
  .item-actions { display: flex; gap: 6px; }
  .btn { border: 1px solid var(--line); background: var(--card); color: var(--fg); border-radius: 8px; padding: 6px 11px; font-size: 12.5px; cursor: pointer; font-weight: 500; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #141413; font-weight: 600; }
  .btn.danger { color: var(--err); }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  footer { margin-top: 16px; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<main>
  <header>
    <div class="brand"><span class="dot"></span><span>Brioi MCP</span></div>
    <button type="button" class="lang-btn" id="langBtn">EN</button>
  </header>
  <section class="card">
    <h1 id="title">上传参考素材</h1>
    <p class="sub" id="subtitle">上传免费且不会触发扣费，生成前会在对话中确认费用；素材仅用于本次创作，约 24 小时后自动清理。</p>
    <div class="meta-row" id="metaRow"></div>
    <div class="banner ok" id="readyBanner" role="status">
      <div>
        <strong id="readyTitle">已上传并校验完成</strong>
        <span id="readySub">现在可以切回原对话并回复「传好了」继续。</span>
      </div>
      <button type="button" class="btn primary" id="copyDoneBtn">复制「传好了」</button>
    </div>
    <div class="banner err" id="errBanner" role="alert">
      <div><strong id="errTitle">提示</strong><span id="errText"></span></div>
    </div>
    <button type="button" class="drop" id="dropZone">
      <div class="drop-title" id="dropTitle">点击选择文件，或将文件拖到这里</div>
      <div class="drop-hint" id="dropHint">支持 PNG / JPEG / WebP / GIF、MP4 / MOV / WebM、MP3 / WAV / M4A / AAC / OGG</div>
    </button>
    <input type="file" id="fileInput" multiple hidden>
    <div class="list" id="fileList" aria-live="polite"></div>
    <footer>
      <span id="footNote">直传临时存储 · 无需登录</span>
      <button type="button" class="btn danger" id="revokeBtn" hidden>撤销本次上传链接</button>
    </footer>
  </section>
</main>
<script>
(() => {
  const I18N = {
    zh: {
      langToggle: 'EN',
      title: '上传参考素材',
      subtitle: '上传免费且不会触发扣费，生成前会在对话中确认费用；素材仅用于本次创作，约 24 小时后自动清理。',
      dropTitle: '点击选择文件，或将文件拖到这里',
      dropHint: '支持 PNG / JPEG / WebP / GIF、MP4 / MOV / WebM、MP3 / WAV / M4A / AAC / OGG',
      readyTitle: (n) => '已上传并校验完成（' + n + ' 个文件）',
      readySub: '现在可以切回原对话并回复「传好了」继续。',
      copyDone: '复制「传好了」',
      copied: '已复制',
      donePhrase: '传好了',
      footNote: '直传临时存储 · 无需登录',
      revoke: '撤销本次上传链接',
      revoked: '本次上传链接已撤销。如需继续，请在对话中重新获取链接。',
      missingLink: '缺少上传凭证或链接已过期，请回到对话中重新让助手生成上传链接。',
      expired: '上传链接已过期或已被使用，请回到对话中重新生成上传链接。',
      heicErr: '暂不支持 iPhone HEIC/AVIF 原图，请先在相册导出为 JPEG/PNG 或截图后再传。',
      unsupportedErr: '不支持该文件格式。',
      sizeErr: (mb) => '文件体积超过上限（最大 ' + mb + ' MiB）。',
      statusQueued: '等待上传…',
      statusUploading: (pct) => '上传中 ' + pct + '%',
      statusVerifying: '正在校验对象…',
      statusReady: '已就绪 ✓',
      statusFailed: '上传失败',
      retry: '重试',
      remove: '移除',
      purposePill: (p) => '用途：' + p,
      modelPill: (m) => '模型：' + m,
      limitPill: (n, mb) => '最多 ' + n + ' 个 · 总额 ' + mb + ' MiB',
      kindsLabel: { image: '图片', video: '视频', audio: '音频' },
    },
    en: {
      langToggle: '中文',
      title: 'Upload Reference Media',
      subtitle: 'Uploading is free and never charges your balance. Your assistant will quote costs before generating. Files auto-delete in ~24h.',
      dropTitle: 'Click to choose files, or drag & drop here',
      dropHint: 'Supports PNG / JPEG / WebP / GIF, MP4 / MOV / WebM, MP3 / WAV / M4A / AAC / OGG',
      readyTitle: (n) => 'Uploaded & verified (' + n + (n === 1 ? ' file)' : ' files)'),
      readySub: 'Return to your chat and reply "Done uploading" to continue.',
      copyDone: 'Copy "Done uploading"',
      copied: 'Copied',
      donePhrase: 'Done uploading',
      footNote: 'Direct temporary upload · No sign-in required',
      revoke: 'Revoke upload session',
      revoked: 'Upload session revoked. Ask your assistant for a new link if needed.',
      missingLink: 'Missing or expired upload link. Ask your assistant to generate a new upload link.',
      expired: 'This upload link has expired or was already claimed. Request a new link in chat.',
      heicErr: 'HEIC/AVIF images are not supported directly. Export as JPEG/PNG or take a screenshot first.',
      unsupportedErr: 'Unsupported file format.',
      sizeErr: (mb) => 'File exceeds the ' + mb + ' MiB limit.',
      statusQueued: 'Queued…',
      statusUploading: (pct) => 'Uploading ' + pct + '%',
      statusVerifying: 'Verifying…',
      statusReady: 'Ready ✓',
      statusFailed: 'Failed',
      retry: 'Retry',
      remove: 'Remove',
      purposePill: (p) => 'Purpose: ' + p,
      modelPill: (m) => 'Model: ' + m,
      limitPill: (n, mb) => 'Up to ' + n + ' files · ' + mb + ' MiB total',
      kindsLabel: { image: 'Images', video: 'Videos', audio: 'Audio' },
    },
  };

  let lang = /^zh/i.test(navigator.language || '') ? 'zh' : 'en';
  const T = () => I18N[lang];
  const $ = (id) => document.getElementById(id);

  const hashParams = new URLSearchParams((location.hash || '').replace(/^#/, ''));
  const queryParams = new URLSearchParams(location.search || '');
  let pendingToken = (hashParams.get('t') || queryParams.get('t') || '').trim();
  if (location.hash || location.search) {
    try { history.replaceState(null, '', location.pathname); } catch {}
  }

  let csrfToken = '';
  let sessionMeta = null;
  let claimed = false;
  let revoked = false;
  const items = []; // { id, assetId, file, name, size, kind, mime, width, height, durationSec, status, pct, err, thumbUrl }

  const MIME_MAP = {
    'image/jpg': 'image/jpeg',
    'video/x-quicktime': 'video/quicktime',
    'audio/mp3': 'audio/mpeg',
    'audio/x-wav': 'audio/wav',
    'audio/wave': 'audio/wav',
    'audio/x-m4a': 'audio/mp4',
    'audio/m4a': 'audio/mp4',
    'audio/x-aac': 'audio/aac',
  };
  const EXT_MIME = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg',
  };
  const ALLOWED = new Set(Object.values(EXT_MIME));

  function showError(msg) {
    $('errText').textContent = msg;
    $('errBanner').classList.add('show');
  }
  function clearError() {
    $('errBanner').classList.remove('show');
  }
  function fmtBytes(b) {
    if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MiB';
    if (b >= 1024) return Math.round(b / 1024) + ' KiB';
    return b + ' B';
  }
  function detectFileMime(file) {
    const ext = ((file.name || '').split('.').pop() || '').toLowerCase();
    if (ext === 'heic' || ext === 'heif' || /heic|heif/i.test(file.type || '')) return 'image/heic';
    if (ext === 'avif' || /avif/i.test(file.type || '')) return 'image/avif';
    const raw = (file.type || '').split(';')[0].trim().toLowerCase();
    const norm = MIME_MAP[raw] || raw;
    if (ALLOWED.has(norm)) return norm;
    return EXT_MIME[ext] || '';
  }

  async function probeMeta(file, kind) {
    const out = {};
    if (kind === 'image') {
      try {
        if (typeof createImageBitmap === 'function') {
          const bmp = await createImageBitmap(file);
          out.width = bmp.width;
          out.height = bmp.height;
          bmp.close?.();
        }
      } catch {}
    } else if (kind === 'video' || kind === 'audio') {
      const url = URL.createObjectURL(file);
      try {
        await new Promise((resolve) => {
          const el = document.createElement(kind);
          el.preload = 'metadata';
          const timer = setTimeout(resolve, 4000);
          el.onloadedmetadata = () => {
            clearTimeout(timer);
            if (Number.isFinite(el.duration) && el.duration > 0) out.durationSec = Math.round(el.duration * 100) / 100;
            if (kind === 'video' && el.videoWidth && el.videoHeight) {
              out.width = el.videoWidth;
              out.height = el.videoHeight;
            }
            resolve();
          };
          el.onerror = () => { clearTimeout(timer); resolve(); };
          el.src = url;
        });
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    return out;
  }

  function applyStaticLabels() {
    const t = T();
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    $('langBtn').textContent = t.langToggle;
    $('title').textContent = t.title;
    $('subtitle').textContent = t.subtitle;
    $('dropTitle').textContent = t.dropTitle;
    $('dropHint').textContent = t.dropHint;
    $('copyDoneBtn').textContent = t.copyDone;
    $('footNote').textContent = t.footNote;
    $('revokeBtn').textContent = t.revoke;
    renderMeta();
    renderList();
  }

  function renderMeta() {
    const row = $('metaRow');
    row.replaceChildren();
    if (!sessionMeta) return;
    const t = T();
    const pills = [];
    if (sessionMeta.purpose) pills.push(t.purposePill(sessionMeta.purpose));
    if (sessionMeta.modelHint) pills.push(t.modelPill(sessionMeta.modelHint));
    if (Array.isArray(sessionMeta.allowedKinds)) {
      pills.push(sessionMeta.allowedKinds.map((k) => t.kindsLabel[k] || k).join(' / '));
      const acceptParts = [];
      if (sessionMeta.allowedKinds.includes('image')) acceptParts.push('image/png,image/jpeg,image/webp,image/gif');
      if (sessionMeta.allowedKinds.includes('video')) acceptParts.push('video/mp4,video/quicktime,video/webm');
      if (sessionMeta.allowedKinds.includes('audio')) acceptParts.push('audio/mpeg,audio/wav,audio/mp4,audio/aac,audio/ogg');
      $('fileInput').accept = acceptParts.join(',');
    }
    if (sessionMeta.maxFiles && sessionMeta.maxTotalBytes) {
      pills.push(t.limitPill(sessionMeta.maxFiles, Math.round(sessionMeta.maxTotalBytes / 1048576)));
    }
    for (const text of pills) {
      const span = document.createElement('span');
      span.className = 'pill';
      span.textContent = text;
      row.appendChild(span);
    }
  }

  function renderList() {
    const list = $('fileList');
    list.replaceChildren();
    const t = T();
    const readyCount = items.filter((it) => it.status === 'ready').length;
    if (readyCount > 0 && !revoked) {
      $('readyTitle').textContent = t.readyTitle(readyCount);
      $('readySub').textContent = t.readySub;
      $('readyBanner').classList.add('show');
    } else {
      $('readyBanner').classList.remove('show');
    }
    $('revokeBtn').hidden = !claimed || revoked;
    $('dropZone').disabled = revoked || (!claimed && !pendingToken);

    for (const it of items) {
      const el = document.createElement('div');
      el.className = 'item';

      const thumb = document.createElement('div');
      thumb.className = 'thumb';
      if (it.thumbUrl) {
        const img = document.createElement('img');
        img.src = it.thumbUrl;
        img.alt = it.name;
        thumb.appendChild(img);
      } else {
        thumb.textContent = (it.kind || 'file').toUpperCase();
      }

      const info = document.createElement('div');
      info.style.minWidth = '0';
      const name = document.createElement('div');
      name.className = 'item-name';
      name.textContent = it.name || it.assetId || 'file';
      const meta = document.createElement('div');
      meta.className = 'item-meta';
      const dims = it.width && it.height ? ' · ' + it.width + '×' + it.height : '';
      const dur = it.durationSec ? ' · ' + it.durationSec + 's' : '';
      let st = t.statusQueued;
      if (it.status === 'uploading') st = t.statusUploading(it.pct || 0);
      else if (it.status === 'verifying') st = t.statusVerifying;
      else if (it.status === 'ready') st = t.statusReady;
      else if (it.status === 'failed') st = (it.err || t.statusFailed);
      meta.textContent = fmtBytes(it.size) + dims + dur + ' · ' + st;
      const bar = document.createElement('div');
      bar.className = 'bar' + (it.status === 'ready' ? ' ok' : it.status === 'failed' ? ' err' : '');
      const fill = document.createElement('i');
      fill.style.width = (it.status === 'ready' || it.status === 'failed' ? 100 : (it.pct || 5)) + '%';
      bar.appendChild(fill);
      info.append(name, meta, bar);

      const actions = document.createElement('div');
      actions.className = 'item-actions';
      if (it.status === 'failed' && it.file) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn';
        retryBtn.textContent = t.retry;
        retryBtn.onclick = () => uploadSingle(it);
        actions.appendChild(retryBtn);
      }
      if (it.status === 'ready' || it.status === 'failed') {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn danger';
        delBtn.textContent = t.remove;
        delBtn.onclick = () => removeItem(it);
        actions.appendChild(delBtn);
      }
      el.append(thumb, info, actions);
      list.appendChild(el);
    }
  }

  async function ensureExchanged() {
    if (claimed) return true;
    if (!pendingToken) {
      showError(T().missingLink);
      return false;
    }
    const res = await fetch('/upload-api/exchange', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Brioi-Upload-Intent': '1' },
      body: JSON.stringify({ token: pendingToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      pendingToken = '';
      showError(data.error_description || T().expired);
      renderList();
      return false;
    }
    pendingToken = '';
    claimed = true;
    csrfToken = data.csrfToken || '';
    sessionMeta = data.session || sessionMeta;
    renderMeta();
    renderList();
    return true;
  }

  function putWithProgress(url, headers, file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url, true);
      xhr.withCredentials = false;
      for (const [k, v] of Object.entries(headers || {})) {
        if (k.toLowerCase() !== 'content-length') xhr.setRequestHeader(k, v);
      }
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else reject(Object.assign(new Error('Upload PUT failed (HTTP ' + xhr.status + ')'), { status: xhr.status }));
      };
      xhr.onerror = () => reject(Object.assign(new Error('Network error during upload'), { retryable: true }));
      xhr.ontimeout = () => reject(Object.assign(new Error('Upload timed out'), { retryable: true }));
      xhr.send(file);
    });
  }

  async function uploadSingle(it) {
    clearError();
    it.status = 'uploading';
    it.pct = 2;
    it.err = '';
    renderList();
    try {
      const presignRes = await fetch('/upload-api/presign', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Brioi-Csrf': csrfToken },
        body: JSON.stringify({ content_type: it.mime, size: it.size, filename: it.name }),
      });
      const presign = await presignRes.json().catch(() => ({}));
      if (!presignRes.ok) throw new Error(presign.error_description || 'Could not start upload');
      it.assetId = presign.assetId;

      let putErr = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await putWithProgress(presign.uploadUrl, presign.uploadHeaders, it.file, (pct) => {
            it.pct = pct;
            renderList();
          });
          putErr = null;
          break;
        } catch (err) {
          putErr = err;
          const retryable = err?.retryable || err?.status === 502 || err?.status === 503 || err?.status === 504;
          if (attempt === 0 && retryable) continue;
          break;
        }
      }
      if (putErr) {
        if (it.assetId) {
          fetch('/upload-api/delete', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', 'X-Brioi-Csrf': csrfToken },
            body: JSON.stringify({ asset_id: it.assetId }),
          }).catch(() => {});
          it.assetId = '';
        }
        throw putErr;
      }

      it.status = 'verifying';
      it.pct = 100;
      renderList();
      const compRes = await fetch('/upload-api/complete', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Brioi-Csrf': csrfToken },
        body: JSON.stringify({
          asset_id: it.assetId,
          ...(it.width ? { width: it.width } : {}),
          ...(it.height ? { height: it.height } : {}),
          ...(it.durationSec ? { duration_sec: it.durationSec } : {}),
        }),
      });
      const comp = await compRes.json().catch(() => ({}));
      if (!compRes.ok) throw new Error(comp.error_description || 'Verification failed');
      it.status = 'ready';
      sessionMeta = comp.session || sessionMeta;
      renderList();
    } catch (err) {
      it.status = 'failed';
      it.err = err?.message || T().statusFailed;
      renderList();
    }
  }

  async function removeItem(it) {
    if (it.assetId && claimed) {
      await fetch('/upload-api/delete', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Brioi-Csrf': csrfToken },
        body: JSON.stringify({ asset_id: it.assetId }),
      }).catch(() => {});
    }
    if (it.thumbUrl) { try { URL.revokeObjectURL(it.thumbUrl); } catch {} }
    const idx = items.indexOf(it);
    if (idx >= 0) items.splice(idx, 1);
    renderList();
  }

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0 || revoked) return;
    clearError();
    if (!(await ensureExchanged())) return;

    const queued = [];
    for (const file of files) {
      const mime = detectFileMime(file);
      if (mime === 'image/heic' || mime === 'image/avif') {
        showError(T().heicErr);
        continue;
      }
      if (!mime) {
        showError(T().unsupportedErr + ' (' + (file.name || 'file') + ')');
        continue;
      }
      const kind = mime.split('/')[0];
      const maxForKind = sessionMeta?.maxFileBytesByKind?.[kind] || (kind === 'video' ? 200 * 1048576 : 50 * 1048576);
      if (file.size <= 0 || file.size > maxForKind) {
        showError(T().sizeErr(Math.round(maxForKind / 1048576)));
        continue;
      }
      const meta = await probeMeta(file, kind);
      const entry = {
        id: Math.random().toString(36).slice(2),
        assetId: '',
        file,
        name: file.name,
        size: file.size,
        kind,
        mime,
        width: meta.width || null,
        height: meta.height || null,
        durationSec: meta.durationSec || null,
        status: 'queued',
        pct: 0,
        err: '',
        thumbUrl: kind === 'image' ? URL.createObjectURL(file) : '',
      };
      items.push(entry);
      queued.push(entry);
    }
    renderList();

    const concurrency = Math.max(1, Number(sessionMeta?.maxConcurrentUploads || 2));
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, queued.length) }, async () => {
      while (cursor < queued.length) {
        const next = queued[cursor++];
        await uploadSingle(next);
      }
    });
    await Promise.all(workers);
  }

  $('langBtn').onclick = () => { lang = lang === 'zh' ? 'en' : 'zh'; applyStaticLabels(); };
  $('copyDoneBtn').onclick = async () => {
    try {
      await navigator.clipboard.writeText(T().donePhrase);
      $('copyDoneBtn').textContent = T().copied;
      setTimeout(() => { $('copyDoneBtn').textContent = T().copyDone; }, 1600);
    } catch {}
  };
  $('revokeBtn').onclick = async () => {
    if (!claimed || revoked) return;
    await fetch('/upload-api/revoke', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Brioi-Csrf': csrfToken },
      body: '{}',
    }).catch(() => {});
    revoked = true;
    showError(T().revoked);
    renderList();
  };

  const drop = $('dropZone');
  const input = $('fileInput');
  drop.onclick = () => { if (!drop.disabled) input.click(); };
  input.onchange = () => { handleFiles(input.files); input.value = ''; };
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); handleFiles(e.dataTransfer?.files); };

  async function init() {
    applyStaticLabels();
    // 1. If opened via a fresh link (#t=...), preview that link first (read-only, never burns token)
    //    so a previous session cookie in the same browser never shadows a new link.
    if (pendingToken) {
      const peekRes = await fetch('/upload-api/peek', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: pendingToken }),
      }).catch(() => null);
      const peek = peekRes ? await peekRes.json().catch(() => null) : null;
      if (peek && peek.valid) {
        sessionMeta = peek;
        renderMeta();
        renderList();
        return;
      }
      pendingToken = '';
    }
    // 2. Otherwise recover an active exchanged session from HttpOnly cookie (page reload)
    const statusRes = await fetch('/upload-api/status', { credentials: 'same-origin' }).catch(() => null);
    if (statusRes && statusRes.ok) {
      const data = await statusRes.json().catch(() => null);
      if (data && data.session) {
        claimed = true;
        csrfToken = data.csrfToken || '';
        sessionMeta = data.session;
        for (const a of data.session.assets || []) {
          items.push({
            id: a.asset_id,
            assetId: a.asset_id,
            file: null,
            name: a.filename || a.asset_id,
            size: a.size,
            kind: a.kind,
            mime: a.mime_type,
            width: a.width || null,
            height: a.height || null,
            durationSec: a.duration_sec || null,
            status: 'ready',
            pct: 100,
            err: '',
            thumbUrl: '',
          });
        }
        renderMeta();
        renderList();
        return;
      }
    }
    showError(T().expired);
    renderList();
  }

  init();
})();
</script>
</body>
</html>`
