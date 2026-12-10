import { createPlayer } from './players.js';

const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();
try {
  tg?.setHeaderColor?.('#0b0b12');
  tg?.setBackgroundColor?.('#0b0b12');
} catch {}

const $ = (s) => document.querySelector(s);
const initData = tg?.initData || '';
// Вне Telegram человек входит по логину и паролю; токен хранится в браузере
let acct = null;
try { acct = JSON.parse(localStorage.getItem('acct') || 'null'); } catch {}
const token = () => (initData ? undefined : acct?.token);
const cred = () => ({ initData, token: token() });
const qs = new URLSearchParams(location.search);
let roomId = tg?.initDataUnsafe?.start_param || qs.get('room') || null;

let cfg = {};
let ws = null;
let player = null;          // текущий плеер
let started = false;        // плеер уже создавался
let gesture = false;        // был ли тап пользователя (без него браузеры блокируют автоплей со звуком)
let muted = false;          // запустили без звука из-за блокировки автоплея
addEventListener('pointerdown', () => (gesture = true), { capture: true, once: true });
let pending = null;         // состояние, полученное до запуска плеера
let rtt = 0;                // задержка до сервера, мс
let suppressUntil = 0;      // игнорировать события плеера, вызванные нами же
let model = { playing: false, time: 0, at: Date.now() };
let retry = 0;
let closed = false;         // комната закрыта — не переподключаемся
let isOwner = false;        // только создатель может закрыть комнату
let hostOnly = false;       // режим «управляет только создатель»
let vseq = 0;               // номер текущего видео: нужен серверу, чтобы отличать «ready/ended» нового ролика от старого
let waiting = false;        // ждём, пока у всех загрузится плеер
let queue = [];             // очередь видео
let people = [];            // кто сейчас в комнате: [{ id, name }]
let nowTitle = null;        // название текущего видео
let hasVideo = false;

const show = (id, on = true) => $(id).classList.toggle('hidden', !on);
const setErr = (t) => ($('#err').textContent = t || '');
const setStatus = (t) => ($('#status').textContent = t || '');
const suppress = (ms = 1500) => (suppressUntil = Date.now() + ms);
const send = (m) => ws?.readyState === 1 && ws.send(JSON.stringify(m));

/* ---------------- Старт ---------------- */

(async function init() {
  cfg = await fetch('/api/config').then((r) => r.json()).catch(() => ({}));
  if (!initData && !acct && !cfg.dev) return showLogin();
  proceed();
})();

function proceed() {
  show('#screen-login', false);
  updateLogout();
  if (roomId) return enterRoom();
  show('#screen-create');
}

/* ---------------- Вход по логину ---------------- */

let regMode = false;
function setTab(reg) {
  regMode = reg;
  $('#tab-login').classList.toggle('on', !reg);
  $('#tab-register').classList.toggle('on', reg);
  show('#login-display', reg);
  show('#login-code', reg && !!cfg.needCode);
  $('#login-submit').textContent = reg ? 'Создать аккаунт' : 'Войти';
  $('#login-pass').autocomplete = reg ? 'new-password' : 'current-password';
  $('#login-err').textContent = '';
}
$('#tab-login').onclick = () => setTab(false);
$('#tab-register').onclick = () => setTab(true);

function showLogin(msg = '') {
  show('#screen-room', false);
  show('#screen-create', false);
  show('#screen-login');
  setTab(false);
  $('#login-err').textContent = msg;
}

$('#login-form').onsubmit = async (e) => {
  e.preventDefault();
  const btn = $('#login-submit');
  btn.disabled = true;
  $('#login-err').textContent = '';
  try {
    const r = await fetch(regMode ? '/api/register' : '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        login: $('#login-name').value,
        password: $('#login-pass').value,
        name: $('#login-display').value,
        code: $('#login-code').value,
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return ($('#login-err').textContent = data.error || 'Ошибка');
    acct = data;
    myId = data.id;
    try { localStorage.setItem('acct', JSON.stringify(data)); } catch {}
    $('#login-pass').value = '';
    proceed();
  } catch {
    $('#login-err').textContent = 'Нет связи с сервером';
  } finally {
    btn.disabled = false;
  }
};

function updateLogout() {
  const b = $('#logout-btn');
  show('#logout-btn', !initData && !!acct);
  b.textContent = acct ? `Выйти из аккаунта (${acct.name})` : '';
}
$('#logout-btn').onclick = () => {
  acct = null;
  myId = 0;
  try { localStorage.removeItem('acct'); } catch {}
  roomId = null;
  showLogin();
};

$('#create-btn').onclick = async () => {
  const url = $('#create-url').value.trim();
  $('#create-err').textContent = '';
  const r = await fetch('/api/room', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...cred(), url }),
  });
  const data = await r.json();
  if (!r.ok) return ($('#create-err').textContent = data.error || 'Ошибка');
  roomId = data.room;
  show('#screen-create', false);
  enterRoom();
};

function enterRoom() {
  show('#screen-room');
  connect();
}

/* ---------------- WebSocket ---------------- */

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => {
    retry = 0;
    setStatus('');
    send({ t: 'join', room: roomId, ...cred() });
  };
  ws.onmessage = (e) => onMessage(JSON.parse(e.data));
  ws.onclose = () => {
    if (closed) return;
    setStatus('Переподключение…');
    setTimeout(connect, Math.min(1000 * 2 ** retry++, 8000));
  };
}

setInterval(() => send({ t: 'ping', c: Date.now() }), 5000);
// Периодическая сверка с сервером — страхует от накопившегося дрейфа
setInterval(() => started && player && send({ t: 'sync' }), 10000);

async function onMessage(m) {
  switch (m.t) {
    case 'pong':
      rtt = Date.now() - m.c;
      break;
    case 'users':
      $('#users-n').textContent = m.n;
      people = m.people || people;
      break;
    case 'error':
      if (m.auth && !initData) { // токен устарел или недействителен
        closed = true;
        ws?.close();
        acct = null;
        try { localStorage.removeItem('acct'); } catch {}
        return showLogin('Войдите заново');
      }
      setErr(m.msg);
      break;
    case 'init':
      $('#users-n').textContent = m.n;
      if (m.reactions) EMOJIS = m.reactions;
      renderHistory(m.chat);
      isOwner = !!m.owner;
      updateClose();
      hostOnly = !!m.hostOnly;
      vseq = m.vseq || 0;
      queue = m.queue || [];
      people = m.people || [];
      hasVideo = !!m.video;
      nowTitle = m.meta?.title ?? null;
      renderFxBar();
      renderNow();
      updateMode();
      setWaiting(!!m.waiting, m.ready, m.total);
      if (!m.video) {
        show('#empty');
        break;
      }
      show('#empty', false);
      if (player && started) {
        applyState(m);
        if (m.waiting) send({ t: 'ready', vseq }); // переподключились во время ожидания
      } else {
        pending = m;
        await startWith(m.video);
      }
      break;
    case 'load':
      show('#empty', false);
      setErr('');
      setStatus(m.src === 'queue' ? '▶️ Следующее видео из очереди' : `${m.by} загрузил(а) видео`);
      vseq = m.vseq;
      hasVideo = true;
      nowTitle = null;
      renderNow();
      setWaiting(true, m.ready, m.total);
      pending = { playing: false, time: 0 }; // стартуем все вместе, когда сервер скажет «start»
      await startWith(m.video);
      break;
    case 'wait':
      setWaiting(true, m.ready, m.total);
      break;
    case 'mode':
      hostOnly = !!m.hostOnly;
      updateMode();
      break;
    case 'queue':
      queue = m.queue || [];
      renderQueue();
      if (m.note) setStatus(m.note);
      break;
    case 'meta':
      nowTitle = m.title;
      renderNow();
      break;
    case 'fx':
      spawnFx(m.emoji);
      break;
    case 'closed':
      closed = true;
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
      player?.destroy();
      player = null;
      started = false;
      $('#player').replaceChildren();
      setWaiting(false);
      endStall();
      show('#screen-room', false);
      $('#closed-duration').textContent = m.duration ? `⏱ Длительность: ${m.duration}` : '';
      show('#closed-duration', !!m.duration);
      show('#screen-closed');
      break;
    case 'chat':
      stopTyping(m.id); // человек отправил сообщение — «печатает» гаснет сразу
      addMsg(m);
      if (m.id !== myId) {
        if (m.mentions?.some((x) => x.id === myId)) {
          playSound('mention');
          haptic('warn');
        } else {
          playSound('msg');
        }
      }
      break;
    case 'typing':
      setTyping(m.id, m.name);
      break;
    case 'sys':
      addSys(m);
      playSound('sys');
      break;
    case 'react':
      renderReactions(m.mid, m.reactions);
      break;
    case 'state':
      if (m.kind === 'stall') setStatus(`⏳ ${m.by || 'Кто-то'} буферизует…`);
      else if (m.kind === 'resume') setStatus('');
      else if (m.by && m.kind !== 'sync') setStatus(`${m.by}: ${{ play: '▶️', pause: '⏸', seek: '⏩' }[m.kind] || ''}`);
      // Любое «настоящее» действие (старт, play, pause, seek) заканчивает ожидание остальных
      if (m.kind !== 'sync' && m.kind !== 'stall') setWaiting(false);
      if (m.kind === 'start') haptic('medium');
      applyState(m);
      break;
  }
}

/* ---------------- Плеер ---------------- */

async function startWith(video) {
  started = true;
  muted = false;
  show('#unmute', false);
  setErr('');
  suppress(4000);
  player?.destroy();
  player = null;
  try {
    player = await createPlayer(video, $('#player'), onPlayerEvent);
  } catch (e) {
    console.error(e);
    return setErr('Не удалось загрузить плеер');
  }
  if (pending) applyState(pending);
  pending = null;
  send({ t: 'ready', vseq }); // плеер создан: сервер считает, сколько человек готовы
}

function expectedTime() {
  return model.time + (model.playing ? (Date.now() - model.at) / 1000 : 0);
}

function applyState(s) {
  const time = s.time + (s.playing ? rtt / 2000 : 0);
  model = { playing: s.playing, time, at: Date.now() };
  if (!player) return;
  suppress();
  if (Math.abs(player.getTime() - time) > 1.5) player.seek(time);
  if (s.playing) {
    // Без жеста пользователя браузер разрешит автоплей только без звука
    if (!gesture && !muted) {
      player.mute?.();
      muted = true;
      show('#unmute');
    }
    player.play();
  } else {
    player.pause();
  }
}

$('#unmute').onclick = () => {
  player?.unmute?.();
  muted = false;
  show('#unmute', false);
};

// Буферизация: сообщаем серверу, только если она затянулась (короткие подвисания и перемотка пауз не вызывают)
let bufTimer = null;
let bufPoll = null;
let stallReported = false;

function endStall() {
  clearTimeout(bufTimer);
  clearInterval(bufPoll);
  bufTimer = bufPoll = null;
  if (stallReported) {
    stallReported = false;
    send({ t: 'buffering', on: false });
  }
}

// Игроку без прав вернём то состояние, которое задал создатель
let revertTimer = null;
function revertSoon() {
  setStatus('🔒 Сейчас управляет только создатель');
  clearTimeout(revertTimer);
  revertTimer = setTimeout(() => applyState({ playing: model.playing, time: expectedTime() }), 400);
}

// События, которые сделал сам пользователь в плеере
function onPlayerEvent(type, time) {
  // Видео закончилось: следующее из очереди запустит сервер. «ended» в первые секунды считаем ложным
  if (type === 'ended') {
    if (time >= 3 && !waiting) send({ t: 'ended', vseq });
    return;
  }
  if (type === 'buffering') {
    if (!model.playing || waiting || bufTimer || stallReported) return;
    bufTimer = setTimeout(() => {
      bufTimer = null;
      stallReported = true;
      send({ t: 'buffering', on: true });
      // Продолжить можно, когда вперёд загружено несколько секунд (если плеер этого не умеет, ждём страховку сервера)
      bufPoll = setInterval(() => {
        if (!player?.bufferedAhead || player.bufferedAhead() >= 4) endStall();
      }, 700);
    }, 3000);
    return;
  }
  if (type === 'play') {
    const wasBuffering = !!bufTimer || stallReported;
    endStall();
    if (wasBuffering) {
      // Подвисли и догнали: подтянемся к остальным, а не «перематываем» всех назад
      model = { playing: true, time, at: Date.now() };
      send({ t: 'sync' });
      return;
    }
  }
  if (Date.now() < suppressUntil) return;
  if (!canControl()) return revertSoon();
  if (type === 'play' && model.playing && Math.abs(expectedTime() - time) < 1.5) return;
  if (type === 'pause' && !model.playing && Math.abs(model.time - time) < 1.5) return;
  model = { playing: type === 'play', time, at: Date.now() };
  send({ t: type, time });
}

// Обнаружение перемотки (у плееров нет надёжного события seek)
setInterval(() => {
  if (!player || Date.now() < suppressUntil || bufTimer || stallReported || waiting) return;
  const cur = player.getTime();
  if (Math.abs(cur - expectedTime()) > 2) {
    if (!canControl()) return revertSoon();
    model = { playing: model.playing, time: cur, at: Date.now() };
    send({ t: 'seek', time: cur });
  }
}, 1000);

/* ---------------- Чат ---------------- */

let myId = tg?.initDataUnsafe?.user?.id ?? acct?.id ?? 0;
let EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🔥']; // сервер пришлёт актуальный список в init
const msgEls = new Map(); // mid -> элемент сообщения

const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text; // textContent — без XSS
  return e;
};

function append(node, forceScroll) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.appendChild(node);
  if (nearBottom || forceScroll) box.scrollTop = box.scrollHeight;
}

function addSys(m) {
  append(el('div', 'sys', m.text), false);
}

function addMsg(m) {
  const mine = m.id === myId;
  const node = el('div', 'msg' + (mine ? ' me' : ''));
  node.append(el('span', 'name', m.name));
  if (m.reply) {
    const q = el('div', 'quote');
    q.append(el('div', 'qname', m.reply.name), el('div', 'qtext', m.reply.text));
    q.onclick = (e) => {
      e.stopPropagation();
      const target = msgEls.get(m.reply.mid);
      if (!target) return; // оригинал уже выпал из истории
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      target.classList.remove('flash');
      void target.offsetWidth; // перезапуск анимации
      target.classList.add('flash');
    };
    node.appendChild(q);
  }
  if (!mine && m.mentions?.some((x) => x.id === myId)) node.classList.add('mentioned');
  node.append(textEl(m), el('div', 'meta', fmtTime(m.ts)));

  const reactions = el('div', 'reactions');
  const picker = el('div', 'picker');
  const rep = el('button', 'rep', '↩ Ответить');
  rep.type = 'button';
  rep.onclick = (e) => {
    e.stopPropagation();
    node.classList.remove('open');
    setReply({ mid: m.mid, name: m.name, text: m.text });
  };
  picker.appendChild(rep);
  for (const emoji of EMOJIS) {
    const b = el('button', null, emoji);
    b.type = 'button';
    b.onclick = (e) => {
      e.stopPropagation();
      send({ t: 'react', mid: m.mid, emoji });
      node.classList.remove('open');
    };
    picker.appendChild(b);
  }
  node.append(reactions, picker);
  node.onclick = () => {
    const open = node.classList.contains('open');
    document.querySelectorAll('.msg.open').forEach((x) => x.classList.remove('open'));
    if (!open) node.classList.add('open'); // тап по сообщению показывает панель реакций
  };

  msgEls.set(m.mid, node);
  renderReactions(m.mid, m.reactions);
  append(node, mine);
}

function renderReactions(mid, reactions = {}) {
  const box = msgEls.get(mid)?.querySelector('.reactions');
  if (!box) return;
  box.replaceChildren();
  for (const [emoji, ids] of Object.entries(reactions)) {
    if (!ids.length) continue;
    const chip = el('button', 'rchip' + (ids.includes(myId) ? ' mine' : ''), `${emoji} ${ids.length}`);
    chip.type = 'button';
    chip.onclick = (e) => {
      e.stopPropagation();
      send({ t: 'react', mid, emoji });
    };
    box.appendChild(chip);
  }
}

function renderHistory(list = []) {
  clearTyping(); // после переподключения старые индикаторы уже неактуальны
  $('#messages').replaceChildren();
  msgEls.clear();
  list.forEach((m) => (m.t === 'sys' ? addSys(m) : addMsg(m)));
  $('#messages').scrollTop = $('#messages').scrollHeight;
}

/* ---------------- Звук (Web Audio, без файлов) ---------------- */

let audio = null;
let soundOn = true;
try { soundOn = localStorage.getItem('sound') !== '0'; } catch {}

function getAudio() {
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
  } catch {}
  return audio;
}
// Браузер разрешает звук только после касания — «будим» аудио при первом тапе
addEventListener('pointerdown', getAudio, { capture: true, once: true });

function playSound(kind) {
  if (!soundOn) return;
  const a = getAudio();
  if (!a || a.state !== 'running') return;
  const beep = (freq, at, dur, vol) => {
    const t = a.currentTime + at;
    const o = a.createOscillator();
    const g = a.createGain();
    o.type = 'sine';
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(a.destination);
    o.start(t);
    o.stop(t + dur + 0.05);
  };
  if (kind === 'msg') {
    beep(880, 0, 0.14, 0.14);
    beep(1320, 0.09, 0.2, 0.12);
  } else if (kind === 'mention') {
    // Упоминание: три восходящих тона, заметнее обычного сообщения
    beep(784, 0, 0.12, 0.16);
    beep(988, 0.1, 0.12, 0.16);
    beep(1319, 0.2, 0.24, 0.15);
  } else {
    beep(520, 0, 0.16, 0.08); // вход/выход — тише и ниже
  }
}

function updateSoundBtn() {
  $('#sound-btn').textContent = soundOn ? '🔔' : '🔕';
}
updateSoundBtn();
$('#sound-btn').onclick = () => {
  soundOn = !soundOn;
  try { localStorage.setItem('sound', soundOn ? '1' : '0'); } catch {}
  updateSoundBtn();
  playSound('msg'); // пробный звук при включении
};

/* ---------------- «Печатает…» ---------------- */

const typers = new Map(); // id → { name, timer }
let lastTypingSent = 0;

function renderTyping() {
  const names = [...typers.values()].map((t) => t.name);
  $('#typing').classList.toggle('on', names.length > 0);
  if (!names.length) return; // текст не очищаем: пока индикатор гаснет, надпись не должна мигать
  $('#typing-text').textContent =
    names.length === 1 ? `${names[0]} печатает`
    : names.length === 2 ? `${names[0]} и ${names[1]} печатают`
    : `${names[0]}, ${names[1]} и ещё ${names.length - 2} печатают`;
}

function setTyping(id, name) {
  clearTimeout(typers.get(id)?.timer);
  // Индикатор сам гаснет через 4 с без новых сигналов (клиент шлёт их каждые ~2,5 с)
  typers.set(id, { name, timer: setTimeout(() => stopTyping(id), 4000) });
  renderTyping();
}

function stopTyping(id) {
  const t = typers.get(id);
  if (!t) return;
  clearTimeout(t.timer);
  typers.delete(id);
  renderTyping();
}

function clearTyping() {
  typers.forEach((t) => clearTimeout(t.timer));
  typers.clear();
  renderTyping();
}

$('#chat-input').addEventListener('input', () => {
  const now = Date.now();
  if (!$('#chat-input').value.trim() || now - lastTypingSent < 2500) return;
  lastTypingSent = now;
  send({ t: 'typing' });
});

/* ---------------- Ответ на сообщение ---------------- */

let replyTo = null; // { mid, name, text }

function setReply(r) {
  replyTo = r;
  $('#reply-bar').classList.toggle('hidden', !r);
  if (r) {
    $('.reply-name').textContent = r.name;
    $('.reply-text').textContent = r.text.replace(/\s+/g, ' ');
    $('#chat-input').focus();
  }
}
$('#reply-cancel').onclick = () => setReply(null);
$('#chat-input').addEventListener('keydown', (e) => e.key === 'Escape' && setReply(null));

$('#chat-form').onsubmit = (e) => {
  e.preventDefault();
  const text = $('#chat-input').value.trim();
  if (!text) return;
  send({ t: 'chat', text, reply: replyTo?.mid });
  $('#chat-input').value = '';
  setReply(null);
  hideMentions();
  haptic('tap');
};

/* ---------------- Вибро-отклик ---------------- */

function haptic(kind) {
  if (!soundOn) return; // одна кнопка 🔔 управляет и звуком, и вибрацией
  const h = tg?.HapticFeedback;
  if (!h) return;
  try {
    if (kind === 'warn') h.notificationOccurred('warning');
    else if (kind === 'select') h.selectionChanged();
    else h.impactOccurred(kind === 'medium' ? 'medium' : 'light');
  } catch {}
}

/* ---------------- Упоминания ---------------- */

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Текст сообщения: @имена из m.mentions подсвечиваем, всё остальное — обычный текст (textContent, без XSS)
function textEl(m) {
  const box = el('div', 'text');
  const names = (m.mentions || []).map((x) => x.name).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!names.length) {
    box.textContent = m.text;
    return box;
  }
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])@(?:${names.map(escRe).join('|')})(?![\\p{L}\\p{N}_])`, 'giu');
  let last = 0;
  for (const hit of m.text.matchAll(re)) {
    if (hit.index > last) box.append(document.createTextNode(m.text.slice(last, hit.index)));
    box.append(el('span', 'mention', hit[0]));
    last = hit.index + hit[0].length;
  }
  if (last < m.text.length) box.append(document.createTextNode(m.text.slice(last)));
  return box;
}

let mentionItems = [];
let mentionIdx = 0;

function hideMentions() {
  mentionItems = [];
  show('#mention-list', false);
}

function updateMentions() {
  const input = $('#chat-input');
  const before = input.value.slice(0, input.selectionStart ?? input.value.length);
  const hit = /(?:^|\s)@([^\s@]*)$/u.exec(before);
  if (!hit) return hideMentions();
  const q = hit[1].toLowerCase();
  mentionItems = people.filter((p) => p.id !== myId && p.name.toLowerCase().startsWith(q)).slice(0, 5);
  if (!mentionItems.length) return hideMentions();
  const box = $('#mention-list');
  box.replaceChildren();
  for (const p of mentionItems) {
    const b = el('button', 'mi', p.name);
    b.type = 'button';
    // pointerdown + preventDefault: поле ввода не теряет фокус, клавиатура не прыгает
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      insertMention(p, hit[1].length);
    });
    box.appendChild(b);
  }
  show('#mention-list');
}

function insertMention(p, typedLen) {
  const input = $('#chat-input');
  const pos = input.selectionStart ?? input.value.length;
  const start = pos - typedLen - 1; // позиция «@»
  input.value = `${input.value.slice(0, start)}@${p.name} ${input.value.slice(pos)}`;
  const caret = start + p.name.length + 2;
  input.setSelectionRange(caret, caret);
  hideMentions();
  haptic('select');
  input.focus();
}

$('#chat-input').addEventListener('input', updateMentions);
$('#chat-input').addEventListener('blur', () => setTimeout(hideMentions, 150));

/* ---------------- Права, ожидание, режим ---------------- */

const canControl = () => !hostOnly || isOwner;

function setWaiting(on, ready, total) {
  waiting = on;
  show('#waiting', on);
  if (!on) return;
  $('#waiting-text').textContent = total ? `Ждём остальных… ${ready ?? 0} из ${total}` : 'Ждём остальных…';
  show('#startnow-btn', canControl());
}

function updateMode() {
  show('#lock', hostOnly);
  show('#mode-btn', isOwner);
  $('#mode-btn').textContent = hostOnly ? '👑' : '👥';
  $('#mode-btn').title = hostOnly ? 'Управляет только создатель — нажмите, чтобы разрешить всем' : 'Управляют все — нажмите, чтобы оставить управление себе';
  $('#mode-btn').setAttribute('aria-pressed', String(hostOnly));
  $('#next-btn').disabled = !canControl();
  $('#load-btn').disabled = false;
  $('#load-btn').textContent = canControl() ? 'Смотреть' : 'В очередь';
  show('#startnow-btn', canControl() && waiting);
  renderQueue();
}

function renderNow() {
  $('#now-title').textContent = !hasVideo ? 'Видео не выбрано' : nowTitle || 'Видео';
  $('#now-title').title = $('#now-title').textContent;
}

/* ---------------- Очередь ---------------- */

function renderQueue() {
  $('#queue-n').textContent = queue.length;
  const box = $('#queue-list');
  box.replaceChildren();
  if (!queue.length) {
    box.append(el('div', 'q-empty', 'Очередь пуста. Нажмите «＋», чтобы добавить видео.'));
    return;
  }
  for (const it of queue) {
    const row = el('div', 'q-item');
    if (it.thumb) {
      const img = document.createElement('img');
      img.className = 'q-thumb';
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = it.thumb;
      row.append(img);
    } else {
      row.append(el('div', 'q-thumb ph', '🎬'));
    }
    const info = el('div', 'q-info');
    info.append(el('div', 'q-title', it.title || 'Видео'), el('div', 'q-by', `добавил(а) ${it.by}`));
    row.append(info);
    if (canControl()) {
      const play = el('button', 'btn small glass icon', '▶');
      play.type = 'button';
      play.title = 'Смотреть сейчас';
      play.onclick = () => {
        send({ t: 'queue_play', qid: it.qid });
        closeSheet();
      };
      row.append(play);
    }
    if (canControl() || it.byId === myId) {
      const del = el('button', 'btn small glass icon', '✕');
      del.type = 'button';
      del.title = 'Убрать из очереди';
      del.onclick = () => send({ t: 'queue_remove', qid: it.qid });
      row.append(del);
    }
    box.append(row);
  }
}

const closeSheet = () => show('#sheet', false);
$('#queue-btn').onclick = () => {
  renderQueue();
  show('#sheet');
};
$('#sheet-close').onclick = closeSheet;
$('#sheet .sheet-back').onclick = closeSheet;
$('#add-btn').onclick = () => {
  const url = $('#load-url').value.trim();
  if (!url) return setErr('Вставьте ссылку, затем нажмите «＋»');
  setErr('');
  send({ t: 'queue_add', url });
  $('#load-url').value = '';
};
$('#next-btn').onclick = () => send({ t: 'next' });
$('#startnow-btn').onclick = () => send({ t: 'startnow' });
$('#mode-btn').onclick = () => {
  haptic('medium');
  send({ t: 'mode', hostOnly: !hostOnly });
};

/* ---------------- Летящие эмодзи ---------------- */

function renderFxBar() {
  const bar = $('#fx-bar');
  bar.replaceChildren();
  for (const emoji of EMOJIS) {
    const b = el('button', 'fx-btn', emoji);
    b.type = 'button';
    b.onclick = () => {
      const now = Date.now();
      if (now - lastFx < 150) return;
      lastFx = now;
      spawnFx(emoji);
      send({ t: 'fx', emoji });
      haptic('light');
    };
    bar.appendChild(b);
  }
}
let lastFx = 0;

function spawnFx(emoji) {
  const layer = $('#fx');
  if (!layer || layer.childElementCount >= 40) return;
  const n = el('span', 'fx-item', emoji);
  n.style.left = `${8 + Math.random() * 80}%`;
  n.style.setProperty('--dx', `${Math.round((Math.random() - 0.5) * 60)}px`);
  n.addEventListener('animationend', () => n.remove());
  layer.appendChild(n);
  setTimeout(() => n.remove(), 3500); // страховка, если анимация отключена
}

/* ---------------- UI ---------------- */

const ask = (text, cb) => (tg?.showConfirm ? tg.showConfirm(text, (ok) => ok && cb()) : confirm(text) && cb());
const leave = () => (tg?.close ? tg.close() : history.back());

function updateClose() {
  $('#close-btn').textContent = isOwner ? 'Закрыть' : 'Выйти';
  $('#close-btn').title = isOwner ? 'Закрыть комнату для всех' : 'Выйти из комнаты';
}

$('#close-btn').onclick = () => {
  if (isOwner) ask('Закрыть комнату для всех участников?', () => send({ t: 'close' }));
  else leave();
};

$('#exit-btn').onclick = leave;
$('#new-room-btn').onclick = () => {
  closed = false;
  roomId = null;
  show('#screen-closed', false);
  $('#create-url').value = '';
  show('#screen-create');
};

// «Смотреть» сразу меняет видео, но в режиме «управляет создатель» у остальных вместо этого видео уходит в очередь
$('#load-form').onsubmit = (e) => {
  e.preventDefault();
  const url = $('#load-url').value.trim();
  if (!url) return;
  setErr('');
  send({ t: canControl() ? 'load' : 'queue_add', url });
  $('#load-url').value = '';
};

$('#share-btn').onclick = async () => {
  const web = !initData; // вне Telegram приглашаем обычной ссылкой на сайт
  const link = !web && cfg.botUsername
    ? `https://t.me/${cfg.botUsername}${cfg.appShortName ? `/${cfg.appShortName}` : ''}?startapp=${roomId}`
    : `${location.origin}/?room=${roomId}`;
  if (!web && tg?.openTelegramLink) {
    return tg.openTelegramLink(`https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent('Смотрим видео вместе 🎬')}`);
  }
  try {
    if (navigator.share) return await navigator.share({ title: 'Смотрим вместе', text: 'Смотрим видео вместе 🎬', url: link });
    await navigator.clipboard.writeText(link);
    setStatus('Ссылка скопирована');
  } catch {
    prompt('Ссылка на комнату:', link);
  }
};
