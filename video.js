// Разбор ссылок на видео: YouTube, RuTube, VK Видео.
// Возвращает { provider, id, ... } или null.

export function parseVideo(input) {
  let u;
  try {
    u = new URL(String(input).trim());
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www\.|m\.)/, '');

  // --- YouTube ---
  if (host === 'youtu.be') {
    const id = u.pathname.slice(1).split('/')[0];
    return /^[\w-]{11}$/.test(id) ? { provider: 'youtube', id } : null;
  }
  if (host === 'youtube.com' || host === 'music.youtube.com') {
    let id = u.searchParams.get('v');
    const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/);
    if (m) id = m[1];
    return id && /^[\w-]{11}$/.test(id) ? { provider: 'youtube', id } : null;
  }

  // --- RuTube ---
  if (host === 'rutube.ru') {
    const m = u.pathname.match(/^\/(?:video|play\/embed|video\/private)\/([0-9a-f]{32})/i);
    if (!m) return null;
    return { provider: 'rutube', id: m[1].toLowerCase(), key: u.searchParams.get('p') || '' };
  }

  // --- VK Видео ---
  if (host === 'vk.com' || host === 'vkvideo.ru' || host === 'vk.ru') {
    // Ссылка для встраивания: video_ext.php?oid=-1&id=2&hash=abc
    if (u.pathname.startsWith('/video_ext.php')) {
      const oid = u.searchParams.get('oid');
      const id = u.searchParams.get('id');
      const hash = u.searchParams.get('hash') || '';
      if (/^-?\d+$/.test(oid || '') && /^\d+$/.test(id || '')) return { provider: 'vk', oid, id, hash };
      return null;
    }
    // Обычная ссылка: /video-123_456 или ?z=video-123_456
    const src = u.pathname + ' ' + (u.searchParams.get('z') || '');
    const m = src.match(/video(-?\d+)_(\d+)/);
    if (m) return { provider: 'vk', oid: m[1], id: m[2], hash: '' };
  }

  return null;
}
