// Единый интерфейс над плеерами YouTube / RuTube / VK.
// createPlayer(video, container, emit) -> { play, pause, seek(t), getTime(), destroy(), mute?, unmute?, bufferedAhead? }
// emit('play' | 'pause' | 'ended' | 'buffering', currentTime) вызывается при действиях пользователя
// (и при наших командах — их фильтрует app.js). 'buffering' умеет только YouTube; у RuTube и VK
// этого события нет, поэтому паузу «из-за чужой буферизации» они не вызывают.

const scripts = {};
function loadScript(src) {
  return (scripts[src] ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Не загрузился ' + src));
    document.head.appendChild(s);
  }));
}

export function createPlayer(video, el, emit) {
  switch (video.provider) {
    case 'youtube': return youtube(video, el, emit);
    case 'rutube': return rutube(video, el, emit);
    case 'vk': return vk(video, el, emit);
    default: return Promise.reject(new Error('unknown provider'));
  }
}

/* ---------------- YouTube ---------------- */

async function youtube(video, el, emit) {
  if (!window.YT?.Player) {
    await new Promise((resolve, reject) => {
      window.onYouTubeIframeAPIReady = resolve;
      loadScript('https://www.youtube.com/iframe_api').catch(reject);
    });
  }
  el.innerHTML = '<div id="yt"></div>';
  return new Promise((resolve) => {
    const p = new YT.Player('yt', {
      videoId: video.id,
      width: '100%',
      height: '100%',
      host: 'https://www.youtube-nocookie.com',
      playerVars: { playsinline: 1, rel: 0, modestbranding: 1, origin: location.origin },
      events: {
        onReady: () => resolve({
          play: () => p.playVideo(),
          pause: () => p.pauseVideo(),
          seek: (t) => p.seekTo(t, true),
          getTime: () => p.getCurrentTime() || 0,
          destroy: () => p.destroy(),
          mute: () => p.mute(),
          unmute: () => p.unMute(),
          // Сколько секунд вперёд уже загружено (чтобы понять, что буферизация закончилась)
          bufferedAhead: () => (p.getVideoLoadedFraction?.() || 0) * (p.getDuration?.() || 0) - (p.getCurrentTime?.() || 0),
        }),
        onStateChange: (e) => {
          if (e.data === 1) emit('play', p.getCurrentTime());
          else if (e.data === 2) emit('pause', p.getCurrentTime());
          else if (e.data === 0) emit('ended', p.getCurrentTime());
          else if (e.data === 3) emit('buffering', p.getCurrentTime());
        },
      },
    });
  });
}

/* ---------------- RuTube (postMessage API) ---------------- */

function rutube(video, el, emit) {
  const f = document.createElement('iframe');
  const key = video.key ? `?p=${encodeURIComponent(video.key)}` : '';
  f.src = `https://rutube.ru/play/embed/${video.id}${key}`;
  f.allow = 'autoplay; fullscreen; clipboard-write; encrypted-media';
  f.allowFullscreen = true;
  el.replaceChildren(f);

  let time = 0;
  const post = (type, data = {}) => f.contentWindow?.postMessage(JSON.stringify({ type, data }), '*');
  const onMsg = (e) => {
    if (e.source !== f.contentWindow) return;
    let m;
    try { m = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
    if (m.type === 'player:currentTime') time = m.data?.time ?? time;
    else if (m.type === 'player:changeState') {
      if (m.data?.state === 'playing') emit('play', time);
      else if (m.data?.state === 'paused') emit('pause', time);
      // Название события конца видео в RuTube сверьте с их документацией: app.js игнорирует «ended» в первые секунды
      else if (m.data?.state === 'stopped' || m.data?.state === 'ended') emit('ended', time);
    } else if (m.type === 'player:ended') emit('ended', time);
  };
  window.addEventListener('message', onMsg);

  return new Promise((resolve) => {
    f.onload = () => resolve({
      play: () => post('player:play'),
      pause: () => post('player:pause'),
      seek: (t) => { time = t; post('player:setCurrentTime', { time: t }); },
      getTime: () => time,
      destroy: () => window.removeEventListener('message', onMsg),
      mute: () => post('player:mute'),
      unmute: () => post('player:unMute'),
    });
  });
}

/* ---------------- VK Видео (VK.VideoPlayer API) ---------------- */

async function vk(video, el, emit) {
  await loadScript('https://vk.com/js/api/videoplayer.js');
  const f = document.createElement('iframe');
  const hash = video.hash ? `&hash=${video.hash}` : '';
  f.src = `https://vk.com/video_ext.php?oid=${video.oid}&id=${video.id}${hash}&js_api=1`;
  f.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
  f.allowFullscreen = true;
  el.replaceChildren(f);

  await new Promise((r) => (f.onload = r));
  const p = window.VK.VideoPlayer(f);
  let time = 0;
  p.on('timeupdate', (e) => { time = e?.time ?? time; });
  p.on('started', () => emit('play', time));
  p.on('resumed', () => emit('play', time));
  p.on('paused', () => emit('pause', time));
  p.on('ended', () => emit('ended', time));

  return {
    play: () => p.play(),
    pause: () => p.pause(),
    seek: (t) => { time = t; p.seek(t); },
    getTime: () => time,
    destroy: () => {},
    mute: () => p.mute?.(),
    unmute: () => p.unmute?.(),
  };
}
