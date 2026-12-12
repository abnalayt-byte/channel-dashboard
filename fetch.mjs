// بيانات لوحة القناة — بيانات YouTube العامة فقط، بدون أي مفتاح API.
// المصادر: صفحة "حول" العامة للقناة (المشتركون / إجمالي المشاهدات / عدد الفيديوهات)
// وخلاصة RSS العامة للقناة (آخر الفيديوهات مع مشاهدات كل فيديو).
const CHANNEL_ID = process.env.CHANNEL_ID || 'UCV0u1LzQxRpMlqhXL8bmb3w';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function getText(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {
        headers: {
          'user-agent': UA,
          'accept-language': 'ar,en;q=0.8',
          'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 1200 * (i + 1))); }
  }
  throw lastErr;
}

function initialData(html) {
  const m = html.match(/(?:var\s+)?ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

function findAll(obj, key, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) { for (const v of obj) findAll(v, key, out); return out; }
  for (const [k, v] of Object.entries(obj)) {
    if (k === key) out.push(v);
    if (v && typeof v === 'object') findAll(v, key, out);
  }
  return out;
}

function firstString(obj, key) {
  const hits = findAll(obj, key).filter(v => typeof v === 'string' && v.trim());
  return hits.length ? hits[0] : null;
}

// "7,188 مشاهدة" -> 7188 | "1.2 ألف" -> 1200 | "3.4K" -> 3400
function parseCount(text) {
  if (!text) return null;
  const t = String(text).replace(/[\u200f\u200e]/g, '').replace(/[,٬]/g, '').trim();
  const m = t.match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  let n = parseFloat(m[1]);
  if (/ألف|الف|K|k/.test(t)) n *= 1e3;
  else if (/مليون|M/.test(t)) n *= 1e6;
  else if (/مليار|B/.test(t)) n *= 1e9;
  return Math.round(n);
}

function decodeXml(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function videosFromRss(xml) {
  return xml.split('<entry>').slice(1).map(e => {
    const id = (e.match(/<yt:videoId>([\w-]{11})<\/yt:videoId>/) || [])[1];
    const title = decodeXml(((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').trim());
    const published = (e.match(/<published>([^<]+)<\/published>/) || [])[1] || null;
    const views = (e.match(/<media:statistics views="(\d+)"/) || [])[1];
    if (!id) return null;
    return { id, title, views: views != null ? Number(views) : null, published };
  }).filter(Boolean);
}

// من تبويب الفيديوهات (احتياطي لو الخلاصة وقعت)
function videosFromInitialData(data) {
  const out = [];
  for (const l of findAll(data, 'lockupViewModel')) {
    try {
      const title = l?.metadata?.lockupMetadataViewModel?.title?.content;
      let id = /^[\w-]{11}$/.test(l?.contentId || '') ? l.contentId : null;
      if (!id) for (const u of findAll(l, 'url')) {
        const m = typeof u === 'string' && u.match(/\/vi\/([\w-]{11})\//);
        if (m) { id = m[1]; break; }
      }
      if (!id || !title) continue;
      const parts = (findAll(l, 'metadataParts')[0] || []).map(p => ({
        text: p?.text?.content || '',
        label: p?.accessibilityLabel || '',
      }));
      const viewsPart = parts.find(p => /مشاهد|view/i.test(p.label + ' ' + p.text));
      out.push({ id, title, views: parseCount(viewsPart ? (viewsPart.label || viewsPart.text) : null), published: null });
    } catch { /* تجاهل */ }
  }
  const seen = new Set();
  return out.filter(v => (seen.has(v.id) ? false : seen.add(v.id)));
}

async function main() {
  const base = 'https://www.youtube.com/channel/' + CHANNEL_ID;
  const out = {
    channelId: CHANNEL_ID,
    channel: { name: null, avatar: null },
    stats: {},
    videos: [],
    sources: {},
    updatedAt: new Date().toISOString(),
  };

  try {
    const html = await getText(base + '/about');
    const data = initialData(html);
    const subs = firstString(data, 'subscriberCountText');
    const views = firstString(data, 'viewCountText');
    const vids = firstString(data, 'videoCountText');
    const title = html.match(/<meta property="og:title" content="([^"]*)"/);
    const avatar = html.match(/<meta property="og:image" content="([^"]*)"/);
    out.stats.subscribers = parseCount(subs);
    out.stats.totalViews = parseCount(views);
    out.stats.videoCount = parseCount(vids);
    out.stats.raw = { subscribers: subs, totalViews: views, videoCount: vids };
    out.channel.name = title ? decodeXml(title[1]) : null;
    out.channel.avatar = avatar ? decodeXml(avatar[1]) : null;
    out.sources.about = true;
  } catch (e) { out.sources.about = 'failed: ' + e.message; }

  try {
    const xml = await getText('https://www.youtube.com/feeds/videos.xml?channel_id=' + CHANNEL_ID);
    out.videos = videosFromRss(xml);
    out.sources.videos = 'rss';
  } catch (e) { out.sources.rss = 'failed: ' + e.message; }

  if (!out.videos.length) {
    try {
      const data = initialData(await getText(base + '/videos'));
      out.videos = videosFromInitialData(data);
      out.sources.videos = 'videos-tab';
    } catch (e) { out.sources.videosTab = 'failed: ' + e.message; }
  }

  out.videos = out.videos.map(v => ({
    ...v,
    thumb: 'https://i.ytimg.com/vi/' + v.id + '/mqdefault.jpg',
    url: 'https://www.youtube.com/watch?v=' + v.id,
  }));

  const ok = out.videos.length > 0 && out.stats.totalViews != null;
  console.log(JSON.stringify(out, null, 2));
  if (!ok) process.exitCode = 1;
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });
