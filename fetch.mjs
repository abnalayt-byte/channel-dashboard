// بيانات لوحة القناة — بيانات YouTube العامة فقط، بدون أي مفتاح API.
// المصادر: صفحة "حول" العامة (المشتركون / إجمالي المشاهدات / عدد الفيديوهات)،
// خلاصة RSS (أحدث 15 فيديو مع مشاهداتها وتاريخ نشرها)، تبويب Shorts وتبويب الفيديوهات
// (باقي الفيديوهات مع مشاهداتها). البيانات بتتجمّع كلها في data.json.
import { readFileSync, existsSync } from 'node:fs';

const CHANNEL_ID = process.env.CHANNEL_ID || 'UCV0u1LzQxRpMlqhXL8bmb3w';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HISTORY_MAX = 120;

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

// أكبر كائن JSON اسمه ytInitialData داخل الصفحة
function initialData(html) {
  let idx = 0, best = null, bestLen = 0;
  while ((idx = html.indexOf('ytInitialData', idx + 1)) >= 0) {
    const start = html.indexOf('{', idx);
    if (start < 0) continue;
    let depth = 0, inStr = false, esc = false;
    for (let p = start; p < html.length; p++) {
      const c = html[p];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          const raw = html.slice(start, p + 1);
          if (raw.length > bestLen) {
            try { best = JSON.parse(raw); bestLen = raw.length; } catch { /* مش JSON صالح */ }
          }
          break;
        }
      }
    }
  }
  return best;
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
const firstString = (obj, key) => (findAll(obj, key).filter(v => typeof v === 'string' && v.trim())[0]) || null;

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
const decodeXml = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&amp;/g, '&');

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

// نص Accessibility في شبكة Shorts بيبقى: "العنوان, عدد المشاهدات - تشغيل فيديو Shorts"
function splitShortLabel(acc) {
  let s = String(acc || '');
  const play = s.indexOf(' - تشغيل');
  if (play >= 0) s = s.slice(0, play);
  const m = s.match(/^(.*),\s*((?:[\d.,]+\s*(?:ألف|الف|[KM]|مليون|مليار)?\s*)?(?:مشاهد\S*|لا مشاهدات|بدون مشاهدات|مشاهدة واحدة|مشاهدتان))\s*$/);
  if (m) return { title: m[1].trim(), viewsText: m[2] };
  const i = s.lastIndexOf(',');
  if (i > 0) return { title: s.slice(0, i).trim(), viewsText: s.slice(i + 1).trim() };
  return { title: s.trim(), viewsText: null };
}
function parseViewWords(t) {
  if (!t) return null;
  if (/لا مشاهدات|بدون مشاهدات/.test(t)) return 0;
  if (/مشاهدة واحدة/.test(t)) return 1;
  if (/مشاهدتان/.test(t)) return 2;
  return parseCount(t);
}

// شبكة Shorts: العنوان والمشاهدات في accessibilityText، والمعرّف في entityId
function shortsFromPage(data) {
  const out = [];
  for (const s of findAll(data, 'shortsLockupViewModel')) {
    const id = (String(s.entityId || '').match(/([\w-]{11})$/) || [])[1]
      || (findAll(s, 'videoId').find(v => typeof v === 'string' && /^[\w-]{11}$/.test(v)));
    const { title, viewsText } = splitShortLabel(s.accessibilityText);
    if (!id || !title) continue;
    out.push({ id, title, views: parseViewWords(viewsText), published: null, kind: 'short' });
  }
  return out;
}

// تبويب الفيديوهات (الفيديوهات الطويلة)
function videosFromPage(data) {
  const out = [];
  for (const l of findAll(data, 'lockupViewModel')) {
    const title = l?.metadata?.lockupMetadataViewModel?.title?.content;
    let id = /^[\w-]{11}$/.test(l?.contentId || '') ? l.contentId : null;
    if (!id) for (const u of findAll(l, 'url')) {
      const m = typeof u === 'string' && u.match(/\/vi\/([\w-]{11})\//);
      if (m) { id = m[1]; break; }
    }
    if (!id || !title) continue;
    const parts = (findAll(l, 'metadataParts')[0] || []).map(p => p.accessibilityLabel || p?.text?.content || '');
    const viewsPart = parts.find(p => /مشاهد|view/i.test(p));
    out.push({ id, title, views: parseCount(viewsPart), published: null, kind: 'video' });
  }
  return out;
}

function mergeVideos(...lists) {
  const byId = new Map();
  const order = [];
  for (const list of lists) {
    for (const v of list) {
      if (!v || !v.id) continue;
      const cur = byId.get(v.id);
      if (!cur) { byId.set(v.id, { ...v }); order.push(v.id); continue; }
      // نكمّل الناقص ونحدّث المشاهدات لو الرقم الجديد أدق/أحدث
      if (v.views != null && (cur.views == null || v.views > cur.views)) cur.views = v.views;
      if (!cur.published && v.published) cur.published = v.published;
      if ((!cur.title || cur.title.length < v.title.length) && v.title) cur.title = v.title;
      if (cur.kind !== 'video' && v.kind) cur.kind = v.kind;
    }
  }
  return order.map(id => byId.get(id));
}

function readPrevious() {
  try {
    if (existsSync('data.json')) return JSON.parse(readFileSync('data.json', 'utf8'));
  } catch { /* أول تشغيل */ }
  return null;
}

async function main() {
  const base = 'https://www.youtube.com/channel/' + CHANNEL_ID;
  const prev = readPrevious();
  const out = {
    channelId: CHANNEL_ID,
    channel: { name: (prev && prev.channel && prev.channel.name) || null, avatar: (prev && prev.channel && prev.channel.avatar) || null },
    stats: {},
    videos: [],
    history: Array.isArray(prev && prev.history) ? prev.history.slice(-HISTORY_MAX) : [],
    sources: {},
    updatedAt: new Date().toISOString(),
  };

  // 1) صفحة "حول"
  try {
    const html = await getText(base + '/about');
    const data = initialData(html);
    const subs = firstString(data, 'subscriberCountText');
    const views = firstString(data, 'viewCountText');
    const vids = firstString(data, 'videoCountText');
    out.stats.subscribers = parseCount(subs);
    out.stats.totalViews = parseCount(views);
    out.stats.videoCount = parseCount(vids);
    const title = html.match(/<meta property="og:title" content="([^"]*)"/);
    const avatar = html.match(/<meta property="og:image" content="([^"]*)"/);
    if (title) out.channel.name = decodeXml(title[1]);
    if (avatar) out.channel.avatar = decodeXml(avatar[1]);
    out.sources.about = true;
  } catch (e) { out.sources.about = 'failed: ' + e.message; }

  // 2) RSS
  let rss = [];
  try {
    rss = videosFromRss(await getText('https://www.youtube.com/feeds/videos.xml?channel_id=' + CHANNEL_ID));
    out.sources.rss = rss.length;
  } catch (e) { out.sources.rss = 'failed: ' + e.message; }

  // 3) تبويب Shorts
  let shorts = [];
  try {
    shorts = shortsFromPage(initialData(await getText(base + '/shorts')));
    out.sources.shorts = shorts.length;
  } catch (e) { out.sources.shorts = 'failed: ' + e.message; }

  // 4) تبويب الفيديوهات (الطويلة)
  let longs = [];
  try {
    longs = videosFromPage(initialData(await getText(base + '/videos')));
    out.sources.videos = longs.length;
  } catch (e) { out.sources.videos = 'failed: ' + e.message; }

  out.videos = mergeVideos(rss, shorts, longs).map(v => ({
    ...v,
    thumb: 'https://i.ytimg.com/vi/' + v.id + '/mqdefault.jpg',
    url: 'https://www.youtube.com/watch?v=' + v.id,
  }));

  const last = out.history[out.history.length - 1];
  if (out.stats.subscribers != null && out.stats.totalViews != null) {
    if (!last || last.subs !== out.stats.subscribers || last.views !== out.stats.totalViews) {
      out.history.push({ t: out.updatedAt, subs: out.stats.subscribers, views: out.stats.totalViews, videos: out.stats.videoCount });
    }
  }

  const ok = out.videos.length >= 5 && out.stats.totalViews != null;
  console.log(JSON.stringify(out, null, 2));
  if (!ok) { console.error('incomplete data: videos=' + out.videos.length + ' views=' + out.stats.totalViews); process.exitCode = 1; }
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });
