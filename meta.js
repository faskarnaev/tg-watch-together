// Название и обложка ролика + оформление сообщения бота.
// YouTube (oEmbed) и RuTube (API) отдают данные публично. Для VK без токена этого нет,
// поэтому там показывается только общее оформление.

const PROVIDERS = { youtube: 'YouTube', rutube: 'RuTube', vk: 'VK Видео' };
const cache = new Map();

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(2500), headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/* --- VK: официальный video.get требует пользовательский токен с особым правом, поэтому читаем
   Open Graph-теги публичной страницы видео (те же, из которых строятся превью ссылок) --- */

const decodeEntities = (s) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

export function ogContent(html, prop) {
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const p = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (p?.toLowerCase() !== prop) continue;
    const c = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    if (c) return decodeEntities(c[1] ?? c[2]).trim() || null;
  }
  return null;
}

// Страницы VK бывают в windows-1251, поэтому кодировку определяем сами
function decodeHtml(buf, contentType = '') {
  const head = new TextDecoder('latin1').decode(buf.slice(0, 2048));
  const cs = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] || /charset=["']?([\w-]+)/i.exec(head)?.[1] || 'utf-8';
  try {
    return new TextDecoder(cs).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

// Заглушки, которые VK отдаёт вместо видео (вход, закрытый доступ), названием считать нельзя
const VK_STUB_TITLE = /^(вход|vk|вконтакте|vk видео|видео вконтакте)(\s*[|—–-].*)?$/i;

export async function fetchVkOg(video) {
  const r = await fetch(`https://vk.com/video${video.oid}_${video.id}`, {
    signal: AbortSignal.timeout(2500),
    headers: { 'user-agent': 'Mozilla/5.0', 'accept-language': 'ru,en;q=0.8' },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = (await r.arrayBuffer()).slice(0, 300_000);
  const html = decodeHtml(buf, r.headers.get('content-type') || '');
  const title = ogContent(html, 'og:title');
  const image = ogContent(html, 'og:image');
  return {
    title: title && !VK_STUB_TITLE.test(title) ? title : null,
    thumb: image && /^https?:\/\//i.test(image) ? image.replace(/^http:/, 'https:') : null,
  };
}

// Никогда не бросает исключений: при любой ошибке вернёт то, что удалось узнать
export async function fetchMeta(video) {
  const key = JSON.stringify([video.provider, video.id, video.oid]);
  if (cache.has(key)) return cache.get(key);

  const meta = { provider: PROVIDERS[video.provider] || '', title: null, author: null, thumb: null };
  try {
    if (video.provider === 'youtube') {
      // Картинку Telegram скачивает сам. Для крупного превью нужна большая: maxres (1280x720) есть не у всех
      // роликов, поэтому проверяем её наличие, иначе берём hqdefault (480x360), который есть всегда
      const id = video.id;
      const watch = `https://www.youtube.com/watch?v=${id}`;
      const [d, hasMax] = await Promise.all([
        getJson(`https://www.youtube.com/oembed?url=${encodeURIComponent(watch)}&format=json`).catch(() => null),
        fetch(`https://i.ytimg.com/vi/${id}/maxresdefault.jpg`, { method: 'HEAD', signal: AbortSignal.timeout(2500) })
          .then((r) => r.ok)
          .catch(() => false),
      ]);
      meta.thumb = `https://i.ytimg.com/vi/${id}/${hasMax ? 'maxresdefault' : 'hqdefault'}.jpg`;
      meta.title = d?.title || null;
      meta.author = d?.author_name || null;
    } else if (video.provider === 'rutube') {
      const p = video.key ? `&p=${encodeURIComponent(video.key)}` : '';
      const d = await getJson(`https://rutube.ru/api/video/${video.id}/?format=json${p}`);
      meta.title = d.title || null;
      meta.author = d.author?.name || null;
      meta.thumb = d.thumbnail_url ? String(d.thumbnail_url).replace(/^http:/, 'https:') : null;
    } else if (video.provider === 'vk') {
      const d = await fetchVkOg(video);
      meta.title = d.title;
      meta.thumb = d.title ? d.thumb : null; // картинку без названия (заглушку) не показываем
    }
  } catch {
    /* оставляем что есть */
  }
  if (meta.title) {
    if (cache.size > 500) cache.clear();
    cache.set(key, meta); // кэшируем только удачные ответы
  }
  return meta;
}

export const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// «1 ч 23 мин», «45 мин», «менее минуты»
export function fmtDuration(ms) {
  const min = Math.floor(ms / 60000);
  if (!(min >= 1)) return 'менее минуты';
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  return [d && `${d} д`, h && `${h} ч`, m && `${m} мин`].filter(Boolean).join(' ');
}

// Текст сообщения (parse_mode: HTML). n — сколько человек сейчас в комнате,
// durationMs — сколько длилась сессия (показывается только у закрытой комнаты)
export function roomText(meta = {}, n = 0, closed = false, durationMs = null) {
  const title = meta.title ? esc(meta.title) : 'Смотрим видео вместе';
  if (closed) {
    const lines = [`🔒 <b>${title}</b>`, 'Комната закрыта.'];
    if (durationMs != null) lines.push(`⏱ Длительность: <b>${fmtDuration(durationMs)}</b>`);
    return lines.join('\n');
  }
  const sub = [meta.provider, meta.author].filter(Boolean).map(esc).join(' · ');
  const lines = [`🎬 <b>${title}</b>`];
  if (sub) lines.push(`<i>${sub}</i>`);
  lines.push('', `👥 В комнате: <b>${n}</b>`, 'Нажмите кнопку, чтобы присоединиться.');
  return lines.join('\n');
}

// Обложка рисуется как превью ссылки над текстом
export function previewOptions(meta = {}, closed = false) {
  if (closed || !meta.thumb) return { is_disabled: true };
  return { url: meta.thumb, prefer_large_media: true, show_above_text: true };
}
