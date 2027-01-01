export const GALLERY_RESOURCE_URI = 'ui://brioi/media-card-v1.html'
export const GALLERY_MIME_TYPE = 'text/html;profile=mcp-app'

export const GALLERY_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Brioi Media Preview</title>
<style>
  :root { color-scheme: light dark; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  body { margin: 0; padding: 4px 0; }
  header { display: flex; align-items: baseline; justify-content: space-between; padding: 6px 2px 10px; gap: 12px; }
  header strong { font-weight: 600; letter-spacing: -0.01em; display: inline-flex; align-items: center; gap: 6px; }
  header strong::before { content: ""; width: 8px; height: 8px; border-radius: 99px; background: #E1A34A; display: inline-block; }
  small { opacity: 0.65; font-size: 12px; }
  #grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .card { display: grid; position: relative; border: 0; padding: 0; background: rgba(128,128,128,0.06); border-radius: 12px; overflow: hidden; text-align: left; }
  .card.full, .card:only-child { grid-column: 1 / -1; }
  button.card { cursor: zoom-in; }
  button.card.zoom { grid-column: 1 / -1; cursor: zoom-out; }
  img, video { display: block; width: 100%; max-height: 460px; object-fit: contain; background: rgba(0,0,0,0.04); }
  button.card.zoom img { max-height: 760px; }
  audio { width: 100%; padding: 14px; box-sizing: border-box; }
  span.badge { position: absolute; bottom: 10px; left: 10px; background: rgba(17, 17, 17, 0.78); color: #fff; padding: 3px 10px; border-radius: 999px; font-size: 12px; backdrop-filter: blur(6px); }
  p.note { grid-column: 1 / -1; margin: 0; overflow-wrap: anywhere; font-size: 13px; opacity: 0.85; padding: 4px 2px; }
  @media (max-width: 380px) { #grid { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<main>
  <header><strong>Brioi MCP</strong><small id="status">Loading preview…</small></header>
  <section id="grid" aria-live="polite"></section>
</main>
<script>
  const grid = document.querySelector('#grid');
  const statusText = document.querySelector('#status');
  const main = document.querySelector('main');
  const send = (message) => parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  let observer;

  function render(result) {
    const content = Array.isArray(result?.content) ? result.content : [];
    const sc = result?.structuredContent || {};
    const inlineImages = content.filter((c) => c && c.type === 'image' && typeof c.data === 'string' && c.data.length > 0);
    const urls = Array.isArray(sc.urls) ? sc.urls : [];
    const mediaKind = sc.kind || '';
    grid.replaceChildren();

    if (inlineImages.length > 0) {
      inlineImages.forEach((item, idx) => {
        const btn = document.createElement('button');
        btn.className = 'card';
        const img = document.createElement('img');
        img.src = 'data:' + (item.mimeType || 'image/jpeg') + ';base64,' + item.data;
        img.alt = 'Image ' + (idx + 1);
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = '#' + (idx + 1);
        btn.append(img, badge);
        if (inlineImages.length > 1) btn.onclick = () => btn.classList.toggle('zoom');
        else btn.disabled = true;
        grid.append(btn);
      });
      statusText.textContent = inlineImages.length > 1 ? inlineImages.length + ' images · click to zoom' : 'Ready';
      return;
    }

    if (urls.length > 0) {
      urls.forEach((url, idx) => {
        const isVideo = mediaKind === 'video' || /\\.(mp4|mov|webm)(\\?|$)/i.test(url);
        const isAudio = mediaKind === 'audio' || /\\.(mp3|wav|m4a|aac|ogg)(\\?|$)/i.test(url);
        if (isVideo) {
          const wrap = document.createElement('div');
          wrap.className = 'card full';
          const v = document.createElement('video');
          v.controls = true;
          v.playsInline = true;
          v.src = url;
          wrap.append(v);
          grid.append(wrap);
        } else if (isAudio) {
          const wrap = document.createElement('div');
          wrap.className = 'card full';
          const a = document.createElement('audio');
          a.controls = true;
          a.src = url;
          wrap.append(a);
          grid.append(wrap);
        } else {
          const btn = document.createElement('button');
          btn.className = 'card';
          const img = document.createElement('img');
          img.src = url;
          img.alt = 'Image ' + (idx + 1);
          const badge = document.createElement('span');
          badge.className = 'badge';
          badge.textContent = '#' + (idx + 1);
          btn.append(img, badge);
          if (urls.length > 1) btn.onclick = () => btn.classList.toggle('zoom');
          else btn.disabled = true;
          grid.append(btn);
        }
      });
      statusText.textContent = sc.model ? sc.model + ' · Ready' : 'Ready';
      return;
    }

    const text = content.find((c) => c && c.type === 'text')?.text || '';
    statusText.textContent = sc.status || 'Done';
    const p = document.createElement('p');
    p.className = 'note';
    p.textContent = text || 'Completed. See output links below.';
    grid.append(p);
  }

  addEventListener('message', (event) => {
    const msg = event.data;
    if (event.source !== parent || msg?.jsonrpc !== '2.0') return;
    if (!observer && msg.id === 1 && msg.result) {
      send({ method: 'ui/notifications/initialized', params: {} });
      observer = new ResizeObserver(() => {
        send({ method: 'ui/notifications/size-changed', params: { height: main.offsetHeight, width: main.offsetWidth } });
      });
      observer.observe(main);
    } else if (msg.method === 'ui/notifications/tool-result') {
      render(msg.params);
    } else if (msg.method === 'ui/resource-teardown') {
      observer?.disconnect();
      grid.replaceChildren();
      send({ id: msg.id, result: {} });
    }
  });

  send({
    id: 1,
    method: 'ui/initialize',
    params: {
      appInfo: { name: 'brioi-media-gallery', version: '1.0.0' },
      appCapabilities: {},
      protocolVersion: '2026-01-26',
    },
  });
</script>
</body>
</html>`

export const GALLERY_CSP_RESOURCE_DOMAINS = Object.freeze([
  'https://media.brioi.com',
  'https://dl.brioi.com',
  'https://vip.brioi.com',
  'https://brioi.com',
])

export function registerGalleryResource(server) {
  server.registerResource(
    'brioi-media-gallery',
    GALLERY_RESOURCE_URI,
    { mimeType: GALLERY_MIME_TYPE },
    async () => ({
      contents: [
        {
          uri: GALLERY_RESOURCE_URI,
          mimeType: GALLERY_MIME_TYPE,
          text: GALLERY_HTML,
          _meta: {
            ui: {
              csp: {
                resourceDomains: [...GALLERY_CSP_RESOURCE_DOMAINS],
              },
            },
          },
        },
      ],
    }),
  )
}
