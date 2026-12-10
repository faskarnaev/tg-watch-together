import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { parseVideo } from './video.js';
import { createAuth, rateLimiter } from './auth.js';
import { fetchMeta, roomText, previewOptions, fmtDuration } from './meta.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const {
  BOT_TOKEN,
  BOT_USERNAME = '',
  APP_SHORT_NAME = 'watch',
  WEBAPP_URL = '',
  PORT = 3000,
  DEV,
  // Папка с аккаунтами (логин/пароль) и необязательный код приглашения для регистрации
  DATA_DIR = path.join(__dirname, 'data'),
  REGISTER_CODE = '',
  // Адрес Telegram Bot API. Меняется, если api.telegram.org недоступен и нужен прокси/зеркало
  TG_API = 'https://api.telegram.org',
} = process.env;
const IS_DEV = DEV === '1';

/* ------------------------------------------------------------------ */
/* Telegram initData                                                   */
/* ------------------------------------------------------------------ */

function validateInitData(initData) {
  if (!initData) {
    return IS_DEV || !BOT_TOKEN ? { id: 0, first_name: 'Гость' } : null;
  }
  if (!BOT_TOKEN) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(str).digest('hex');
  const a = Buffer.from(calc);
  const b = Buffer.from(hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const age = Date.now() / 1000 - Number(p.get('auth_date') || 0);
  if (age > 86400) return null;
  try {
    return JSON.parse(p.get('user') || 'null');
  } catch {
    return null;
  }
}

const auth = createAuth({ dir: DATA_DIR, registerCode: REGISTER_CODE });
const authLimit = rateLimiter(10, 60_000);

// Кто пришёл: из Telegram (initData) или по токену входа
const authUser = (m) => (m?.token ? auth.verify(m.token) : validateInitData(m?.initData));

/* ------------------------------------------------------------------ */
/* Комнаты                                                             */
/* ------------------------------------------------------------------ */

const rooms = new Map();
const closedRooms = new Map(); // id → длительность сессии (текст или null). Закрытые комнаты не воскрешаем по старой ссылке
const ROOM_ID_RE = /^[a-z0-9]{6,16}$/;

export function createRoom(video = null, id = crypto.randomBytes(5).toString('hex'), owner = null) {
  // autostart: видео стартует с нуля, когда в комнату зайдёт первый участник
  const room = { id, video, playing: false, time: 0, at: Date.now(), touched: Date.now(), clients: new Set(), autostart: !!video, chat: [], owner, members: new Map(), seq: 0,
    hostOnly: false, // true: play/pause/перемотка/смена видео только у создателя
    vseq: video ? 1 : 0, // номер текущего видео: отсекает устаревшие сообщения («ended» от прошлого ролика)
    ended: false, queue: [], qseq: 0,
    waiting: false, waitTimer: null, ready: new Set(), // «ждём всех»: кто уже загрузил плеер
    stalled: new Set(), stallPaused: false, stallTimer: null, // у кого сейчас буферизация
    // Сообщения бота об этой комнате (их правим, когда меняется число людей): { chat_id, message_id } или { inline_message_id }
    meta: null, posts: [], notified: -1, notifyTimer: null,
    startedAt: null }; // когда зашёл первый участник: от этого момента считаем длительность сессии
  rooms.set(id, room);
  return room;
}

const currentTime = (r) => r.time + (r.playing ? (Date.now() - r.at) / 1000 : 0);

function setState(r, playing, time) {
  r.playing = playing;
  r.time = time;
  r.at = Date.now();
  r.touched = Date.now();
}

const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];

// Сколько разных людей сейчас в комнате (а не соединений: у одного человека их может быть несколько)
const peopleList = (r) => [...r.members].filter(([, m]) => m.count > 0).map(([id, m]) => ({ id, name: m.name }));
const online = (r) => peopleList(r).length;

// Системное сообщение в чате («N присоединился(-ась)…»). Хранится в истории, как и обычные
function sysMsg(r, text, except) {
  const msg = { t: 'sys', text, ts: Date.now() };
  r.chat.push(msg);
  if (r.chat.length > 50) r.chat.shift();
  broadcast(r, msg, except);
}

function broadcast(r, msg, except) {
  const s = JSON.stringify(msg);
  for (const c of r.clients) if (c !== except && c.readyState === 1) c.send(s);
}

/* --- Управление просмотром: очередь, «ждём всех», пауза при чужой буферизации --- */

const MAX_QUEUE = 20;
const WAIT_MS = Number(process.env.WAIT_MS) || 12000; // сколько максимум ждём остальных после загрузки видео
const STALL_MAX_MS = Number(process.env.STALL_MAX_MS) || 10000; // сколько максимум держим паузу из-за чужой буферизации

const canControl = (r, uid) => !r.hostOnly || r.owner === uid;

const publicQueue = (r) =>
  r.queue.map(({ qid, by, byId, meta }) => ({
    qid, by, byId, title: meta?.title ?? null, provider: meta?.provider ?? '', thumb: meta?.thumb ?? null,
  }));

const readyCount = (r) => peopleList(r).filter((p) => r.ready.has(p.id)).length;
const waitInfo = (r) => ({ ready: readyCount(r), total: online(r) });

// Новое видео: все стоят на паузе в 0:00, пока у каждого не загрузится плеер (или не истечёт таймаут)
function startWaiting(r) {
  clearTimeout(r.waitTimer);
  r.waiting = true;
  r.ready.clear();
  setState(r, false, 0);
  r.waitTimer = setTimeout(() => endWaiting(r), WAIT_MS);
}

function endWaiting(r) {
  if (!r.waiting) return;
  clearTimeout(r.waitTimer);
  r.waiting = false;
  setState(r, true, 0);
  broadcast(r, { t: 'state', playing: true, time: 0, kind: 'start' });
}

function checkWait(r) {
  if (!r.waiting) return;
  if (readyCount(r) >= online(r)) endWaiting(r);
  else broadcast(r, { t: 'wait', ...waitInfo(r) });
}

// Кто-то буферизует дольше пары секунд: ставим всех на паузу и продолжаем, когда у него всё готово
function updateStall(r, by) {
  if (r.stalled.size && r.playing && !r.stallPaused) {
    r.stallPaused = true;
    setState(r, false, currentTime(r));
    broadcast(r, { t: 'state', playing: false, time: r.time, kind: 'stall', by });
    clearTimeout(r.stallTimer);
    r.stallTimer = setTimeout(() => { r.stalled.clear(); updateStall(r); }, STALL_MAX_MS); // страховка от «зависшей» паузы
  } else if (!r.stalled.size && r.stallPaused) {
    r.stallPaused = false;
    clearTimeout(r.stallTimer);
    setState(r, true, r.time);
    broadcast(r, { t: 'state', playing: true, time: r.time, kind: 'resume' });
  }
}

function refreshMeta(r) {
  if (!r.video) return;
  const seq = r.vseq;
  fetchMeta(r.video).then((meta) => {
    if (r.vseq !== seq || r.closed) return;
    r.meta = meta;
    broadcast(r, { t: 'meta', title: meta.title, provider: meta.provider });
    r.notified = -1; // обновить название и обложку в сообщениях бота
    scheduleNotify(r);
  });
}

function loadVideo(r, video, by, src = 'user') {
  r.video = video;
  r.autostart = false;
  r.ended = false;
  r.vseq++;
  r.meta = null;
  clearTimeout(r.stallTimer);
  r.stalled.clear();
  r.stallPaused = false;
  startWaiting(r);
  broadcast(r, { t: 'load', video, by, src, vseq: r.vseq, waiting: true, ...waitInfo(r) });
  refreshMeta(r);
}

function playNext(r, by) {
  const item = r.queue.shift();
  if (!item) return false;
  broadcast(r, { t: 'queue', queue: publicQueue(r) });
  loadVideo(r, item.video, by ?? item.by, 'queue');
  return true;
}

// Упоминания «@Имя» среди тех, кто сейчас в комнате. Длинные имена проверяем первыми,
// чтобы «@Анна» не засчитывалось ещё и как «@Ан»
function findMentions(text, people) {
  let rest = text.toLowerCase();
  const found = [];
  for (const p of [...people].sort((a, b) => b.name.length - a.name.length)) {
    const needle = `@${p.name.toLowerCase()}`;
    let hit = false;
    let i = 0;
    while ((i = rest.indexOf(needle, i)) !== -1) {
      const end = i + needle.length;
      // «@Аня» внутри «@Анястасия» и адрес почты вроде «a@Аня.ru» упоминанием не считаем
      if (/[\p{L}\p{N}_]/u.test(rest[end] ?? '') || /[\p{L}\p{N}_]/u.test(rest[i - 1] ?? '')) { i = end; continue; }
      hit = true;
      rest = rest.slice(0, i) + ' '.repeat(needle.length) + rest.slice(end);
      i = end;
    }
    if (hit) found.push({ id: p.id, name: p.name });
  }
  return found;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, r] of rooms) {
    if (r.clients.size === 0 && now - r.touched > 6 * 3600 * 1000) rooms.delete(id);
  }
}, 10 * 60 * 1000).unref();

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e5) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(data || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

const json = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/api/config') {
    return json(res, 200, { botUsername: BOT_USERNAME, appShortName: APP_SHORT_NAME, needCode: auth.needCode, dev: IS_DEV });
  }

  if ((url.pathname === '/api/register' || url.pathname === '/api/login') && req.method === 'POST') {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!authLimit(ip)) return json(res, 429, { error: 'Слишком много попыток, подождите минуту' });
    const body = await readBody(req);
    const r = url.pathname === '/api/register' ? auth.register(body) : auth.login(body);
    return r.error ? json(res, 400, { error: r.error }) : json(res, 200, r.ok);
  }

  if (url.pathname === '/api/room' && req.method === 'POST') {
    const body = await readBody(req);
    const owner = authUser(body);
    if (!owner) return json(res, 401, { error: 'unauthorized' });
    let video = null;
    if (body.url) {
      video = parseVideo(body.url);
      if (!video) return json(res, 400, { error: 'Не удалось распознать ссылку' });
    }
    return json(res, 200, { room: createRoom(video, undefined, owner.id).id });
  }

  // Статика
  let rel = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});

/* ------------------------------------------------------------------ */
/* WebSocket                                                           */
/* ------------------------------------------------------------------ */

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024 });

wss.on('connection', (ws) => {
  let room = null;
  let user = null;
  let lastChat = 0;
  let lastTyping = 0;
  let lastFx = 0;
  const send = (m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
  const sendUsers = () => broadcast(room, { t: 'users', n: online(room), people: peopleList(room) });
  const num = (v) => (Number.isFinite(v) ? Math.max(0, v) : 0);
  // Отказ в управлении + возврат клиента к настоящему состоянию (его плеер мог уже поменяться)
  const deny = () => {
    send({ t: 'error', msg: 'Сейчас управляет только создатель комнаты' });
    send({ t: 'state', playing: room.playing, time: currentTime(room), kind: 'sync' });
  };

  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }

    if (m.t === 'ping') return send({ t: 'pong', c: m.c });

    if (m.t === 'join') {
      user = authUser(m);
      if (!user) return send({ t: 'error', msg: 'Ошибка авторизации', auth: true });
      if (!ROOM_ID_RE.test(m.room || '')) return send({ t: 'error', msg: 'Некорректный ID комнаты' });
      // Комнаты живут в памяти: после перезапуска сервера пересоздаём по тому же ID
      if (closedRooms.has(m.room)) return send({ t: 'closed', duration: closedRooms.get(m.room) });
      room = rooms.get(m.room) ?? createRoom(null, m.room, user.id);
      if (room.owner == null) room.owner = user.id;
      room.clients.add(ws);
      room.touched = Date.now();
      room.startedAt ??= Date.now();
      // Учёт участников: быстрый реконнект (в пределах нескольких секунд) не считается выходом/входом
      let member = room.members.get(user.id);
      const isNew = !member;
      if (!member) {
        member = { name: user.first_name || 'Кто-то', count: 0, timer: null };
        room.members.set(user.id, member);
      }
      clearTimeout(member.timer);
      member.timer = null;
      member.count++;
      if (room.autostart && room.video) {
        room.autostart = false;
        startWaiting(room); // первый зашедший: ждём, пока загрузится плеер, и видео стартует
      }
      send({
        t: 'init', video: room.video, playing: room.playing, time: currentTime(room), n: online(room),
        people: peopleList(room), chat: room.chat, owner: room.owner === user.id, reactions: REACTIONS,
        hostOnly: room.hostOnly, vseq: room.vseq, queue: publicQueue(room),
        waiting: room.waiting, ...waitInfo(room),
        meta: room.meta ? { title: room.meta.title, provider: room.meta.provider } : null,
      });
      sendUsers();
      checkWait(room);
      if (room.video && !room.meta) refreshMeta(room);
      scheduleNotify(room);
      if (isNew) sysMsg(room, `${member.name} присоединился(-ась) к комнате`, ws);
      return;
    }

    if (!room) return;
    const by = user?.first_name || 'Кто-то';

    switch (m.t) {
      case 'load': {
        if (!canControl(room, user.id)) return deny();
        const video = parseVideo(m.url);
        if (!video) return send({ t: 'error', msg: 'Не удалось распознать ссылку (YouTube, RuTube или VK Видео)' });
        loadVideo(room, video, by);
        break;
      }
      case 'play':
      case 'pause':
      case 'seek': {
        if (!canControl(room, user.id)) return deny();
        // Ручное действие отменяет ожидание остальных и паузу из-за чужой буферизации
        clearTimeout(room.waitTimer);
        room.waiting = false;
        clearTimeout(room.stallTimer);
        room.stallPaused = false;
        room.ended = false;
        const playing = m.t === 'seek' ? room.playing : m.t === 'play';
        setState(room, playing, num(m.time));
        broadcast(room, { t: 'state', playing, time: room.time, by, kind: m.t }, ws);
        break;
      }
      // Плеер у человека готов (после загрузки видео)
      case 'ready':
        if (room.waiting && m.vseq === room.vseq) {
          room.ready.add(user.id);
          checkWait(room);
        }
        break;
      case 'startnow':
        if (!canControl(room, user.id)) return deny();
        endWaiting(room);
        break;
      // У человека затянулась буферизация (клиент сообщает, только если она длится несколько секунд)
      case 'buffering':
        if (room.waiting || !room.video) break;
        if (m.on) room.stalled.add(user.id);
        else room.stalled.delete(user.id);
        updateStall(room, by);
        break;
      // Видео доиграло: берём следующее из очереди (устаревшие сообщения от прошлого ролика отсекает vseq)
      case 'ended':
        if (m.vseq !== room.vseq || room.waiting) break;
        if (!playNext(room, by)) room.ended = true;
        break;
      case 'queue_add': {
        const video = parseVideo(m.url);
        if (!video) return send({ t: 'error', msg: 'Не удалось распознать ссылку (YouTube, RuTube или VK Видео)' });
        if (room.queue.length >= MAX_QUEUE) return send({ t: 'error', msg: `Очередь заполнена (максимум ${MAX_QUEUE})` });
        const item = { qid: ++room.qseq, video, by, byId: user.id, meta: null };
        room.queue.push(item);
        room.touched = Date.now();
        broadcast(room, { t: 'queue', queue: publicQueue(room), note: `${by} добавил(а) видео в очередь` });
        fetchMeta(video).then((meta) => {
          item.meta = meta;
          if (room.queue.includes(item)) broadcast(room, { t: 'queue', queue: publicQueue(room) });
        });
        // Если сейчас ничего не играет (или всё доиграло) — первое добавленное видео стартует сразу
        if (!room.video || room.ended) playNext(room, by);
        break;
      }
      case 'queue_remove': {
        const item = room.queue.find((x) => x.qid === m.qid);
        if (!item) break;
        if (!canControl(room, user.id) && item.byId !== user.id) return send({ t: 'error', msg: 'Удалять чужие видео может только создатель' });
        room.queue = room.queue.filter((x) => x !== item);
        broadcast(room, { t: 'queue', queue: publicQueue(room) });
        break;
      }
      case 'queue_play': {
        if (!canControl(room, user.id)) return deny();
        const item = room.queue.find((x) => x.qid === m.qid);
        if (!item) break;
        room.queue = room.queue.filter((x) => x !== item);
        broadcast(room, { t: 'queue', queue: publicQueue(room) });
        loadVideo(room, item.video, by, 'queue');
        break;
      }
      case 'next':
        if (!canControl(room, user.id)) return deny();
        if (!playNext(room, by)) send({ t: 'error', msg: 'Очередь пуста' });
        break;
      case 'mode': {
        if (room.owner !== user.id) return send({ t: 'error', msg: 'Режим меняет только создатель комнаты' });
        room.hostOnly = !!m.hostOnly;
        broadcast(room, { t: 'mode', hostOnly: room.hostOnly });
        sysMsg(room, room.hostOnly ? `${by} включил(а) режим «управляет только хост»` : `${by} вернул(а) управление всем`);
        break;
      }
      // Эмодзи, летящие поверх видео. Ничего не храним
      case 'fx': {
        if (!REACTIONS.includes(m.emoji)) break;
        const now = Date.now();
        if (now - lastFx < 120) break;
        lastFx = now;
        broadcast(room, { t: 'fx', emoji: m.emoji, id: user?.id ?? 0, name: by }, ws);
        break;
      }
      case 'close': {
        if (room.owner !== user?.id) return send({ t: 'error', msg: 'Закрыть комнату может только её создатель' });
        const duration = room.startedAt ? fmtDuration(Date.now() - room.startedAt) : null;
        closedRooms.set(room.id, duration);
        room.closed = true; // после этого сообщения бота больше не «оживляем»
        clearTimeout(room.waitTimer);
        clearTimeout(room.stallTimer);
        refreshPosts(room, true); // в сообщениях бота: «Комната закрыта», без кнопки
        broadcast(room, { t: 'closed', duration });
        for (const c of room.clients) c.close();
        rooms.delete(room.id);
        break;
      }
      case 'chat': {
        const text = String(m.text ?? '').trim().slice(0, 500);
        const now = Date.now();
        if (!text || now - lastChat < 500) break; // защита от флуда
        lastChat = now;
        // Ответ на сообщение: храним короткую цитату, чтобы она осталась, даже если оригинал выпадет из истории
        let reply;
        const target = m.reply != null && room.chat.find((x) => x.t === 'chat' && x.mid === m.reply);
        if (target) reply = { mid: target.mid, name: target.name, text: target.text.replace(/\s+/g, ' ').slice(0, 100) };
        const mentions = findMentions(text, peopleList(room));
        const msg = { t: 'chat', mid: ++room.seq, id: user?.id ?? 0, name: by, text, ts: now, reactions: {}, reply, mentions };
        room.chat.push(msg);
        if (room.chat.length > 50) room.chat.shift(); // храним последние 50
        room.touched = now;
        broadcast(room, msg);
        break;
      }
      case 'typing': {
        // Ничего не храним: просто передаём остальным, что человек сейчас набирает текст
        const now = Date.now();
        if (now - lastTyping < 1000) break;
        lastTyping = now;
        broadcast(room, { t: 'typing', id: user?.id ?? 0, name: by }, ws);
        break;
      }
      case 'react': {
        if (!REACTIONS.includes(m.emoji)) break;
        const msg = room.chat.find((x) => x.t === 'chat' && x.mid === m.mid);
        if (!msg) break;
        const list = (msg.reactions[m.emoji] ??= []);
        const i = list.indexOf(user.id);
        if (i >= 0) list.splice(i, 1); // повторное нажатие снимает реакцию
        else list.push(user.id);
        if (!list.length) delete msg.reactions[m.emoji];
        room.touched = Date.now();
        broadcast(room, { t: 'react', mid: msg.mid, reactions: msg.reactions });
        break;
      }
      case 'sync':
        send({ t: 'state', playing: room.playing, time: currentTime(room), kind: 'sync' });
        break;
    }
  });

  ws.on('close', () => {
    if (!room) return;
    const r = room;
    r.clients.delete(ws);
    if (r.closed) return;
    r.touched = Date.now();
    const uid = user.id;
    const member = r.members.get(uid);
    if (member && --member.count <= 0) {
      member.count = 0;
      r.stalled.delete(uid); // ушёл — больше не держит всех на паузе
      // Пауза 5 с: если человек вернётся (обрыв связи), сообщение о выходе не покажем
      member.timer = setTimeout(() => {
        if (r.members.get(uid) !== member) return;
        r.members.delete(uid);
        if (!closedRooms.has(r.id)) sysMsg(r, `${member.name} покинул(-а) комнату`);
      }, 5000);
    }
    broadcast(r, { t: 'users', n: online(r), people: peopleList(r) });
    updateStall(r);
    checkWait(r);
    scheduleNotify(r);
  });
});

server.listen(PORT, () => console.log(`Сервер: http://localhost:${PORT}`));

/* ------------------------------------------------------------------ */
/* Telegram-бот (long polling, без зависимостей)                       */
/* ------------------------------------------------------------------ */

const URL_RE = /https?:\/\/[^\s]+/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tg(method, body) {
  const r = await fetch(`${TG_API}/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
}

// С short name: t.me/бот/имя?startapp=…  Без него (главное мини-приложение): t.me/бот?startapp=…
const deepLink = (room) => `https://t.me/${BOT_USERNAME}${APP_SHORT_NAME ? `/${APP_SHORT_NAME}` : ''}?startapp=${room}`;

function watchKeyboard(roomId, isPrivate) {
  const text = '▶️ Смотреть вместе';
  const button = isPrivate && WEBAPP_URL
    ? { text, web_app: { url: `${WEBAPP_URL}/?room=${roomId}` } }
    : { text, url: deepLink(roomId) };
  return { inline_keyboard: [[button]] };
}

/* --- Живое сообщение: правим текст, когда меняется число людей в комнате --- */

// Не чаще раза в 2 секунды на комнату: у Telegram есть лимиты на правку сообщений
function scheduleNotify(r) {
  if (!BOT_TOKEN || !r.posts.length || r.notifyTimer || r.closed) return;
  r.notifyTimer = setTimeout(() => {
    r.notifyTimer = null;
    refreshPosts(r).catch((e) => console.error('refreshPosts', e.message));
  }, 2000);
}

async function refreshPosts(r, closed = false) {
  const n = online(r);
  if (r.closed && !closed) return;
  if (!closed && n === r.notified) return;
  r.notified = n;
  const base = {
    text: roomText(r.meta || {}, n, closed, closed && r.startedAt ? Date.now() - r.startedAt : null),
    parse_mode: 'HTML',
    link_preview_options: previewOptions(r.meta || {}, closed),
  };
  for (const p of r.posts) {
    const target = p.inline_message_id
      ? { inline_message_id: p.inline_message_id }
      : { chat_id: p.chat_id, message_id: p.message_id };
    // Без reply_markup Telegram убрал бы кнопку, поэтому передаём её снова (при закрытии — намеренно без неё)
    const body = { ...target, ...base, ...(closed ? {} : { reply_markup: p.markup }) };
    try {
      const res = await tg('editMessageText', body);
      if (!res.ok && !/not modified/i.test(res.description || '')) console.error('editMessageText:', res.description);
    } catch (e) {
      console.error('editMessageText:', e.cause?.code || e.message);
    }
  }
}

async function handleUpdate(u) {
  // Telegram сообщает, какой результат inline-режима выбрали, и даёт id сообщения, которое можно потом править.
  // Работает, только если у бота включён inline feedback (BotFather → /setinlinefeedback)
  if (u.chosen_inline_result) {
    const c = u.chosen_inline_result;
    const room = rooms.get(c.result_id);
    if (room && c.inline_message_id) {
      room.posts.push({ inline_message_id: c.inline_message_id, markup: watchKeyboard(room.id, false) });
      room.notified = online(room);
      scheduleNotify(room); // вдруг кто-то уже успел зайти, пока шла отправка
    }
    return;
  }

  if (u.inline_query) {
    const q = u.inline_query;
    const m = q.query.match(URL_RE);
    const video = m && parseVideo(m[0]);
    // Кнопка над результатами открывает мини-апп сразу, без отправки сообщения в чат
    const openApp = (query = '') => (WEBAPP_URL
      ? { text: query ? '▶️ Открыть и смотреть' : '▶️ Открыть приложение', web_app: { url: `${WEBAPP_URL}/${query}` } }
      : { text: 'Вставьте ссылку на YouTube / RuTube / VK', start_parameter: 'help' });
    if (!video) {
      return tg('answerInlineQuery', {
        inline_query_id: q.id,
        results: [],
        cache_time: 0,
        is_personal: true,
        button: openApp(),
      });
    }
    // Одна комната на кнопку и на сообщение: открыв её, вы смотрите, а «Пригласить» зовёт остальных
    const meta = await fetchMeta(video); // не дольше ~2,5 с: на inline-запрос нужно ответить быстро
    const room = createRoom(video, undefined, q.from.id);
    room.meta = meta;
    return tg('answerInlineQuery', {
      inline_query_id: q.id,
      cache_time: 0,
      is_personal: true,
      button: openApp(`?room=${room.id}`),
      results: [{
        type: 'article',
        id: room.id,
        title: meta.title || 'Смотреть вместе',
        description: [meta.provider, meta.author].filter(Boolean).join(' · ') || m[0],
        ...(meta.thumb ? { thumbnail_url: meta.thumb } : {}),
        input_message_content: {
          message_text: roomText(meta, 0),
          parse_mode: 'HTML',
          link_preview_options: previewOptions(meta),
        },
        reply_markup: watchKeyboard(room.id, false),
      }],
    });
  }

  const msg = u.message;
  if (!msg?.text) return;
  const isPrivate = msg.chat.type === 'private';
  const isCmd = /^\/watch(@\w+)?(\s|$)/.test(msg.text);
  const isStart = /^\/start(@\w+)?(\s|$)/.test(msg.text);

  if (isStart) {
    return tg('sendMessage', {
      chat_id: msg.chat.id,
      text: '👋 Я помогаю смотреть видео вместе с синхронизацией.\n\nОтправьте ссылку (YouTube, RuTube, VK Видео) или команду /watch <ссылка> — в личке или в группе.',
    });
  }

  if (!isCmd && !isPrivate) return;
  const m = msg.text.match(URL_RE) || (msg.reply_to_message?.text || '').match(URL_RE);
  const video = m ? parseVideo(m[0]) : null;
  if (m && !video) {
    return tg('sendMessage', { chat_id: msg.chat.id, text: '😕 Не удалось распознать ссылку. Поддерживаются YouTube, RuTube и VK Видео.' });
  }
  if (!m && !isCmd) return;

  const meta = video ? await fetchMeta(video) : {};
  const room = createRoom(video, undefined, msg.from?.id ?? null);
  room.meta = meta;
  const markup = watchKeyboard(room.id, isPrivate);
  const res = await tg('sendMessage', {
    chat_id: msg.chat.id,
    text: roomText(meta, 0),
    parse_mode: 'HTML',
    link_preview_options: previewOptions(meta),
    reply_markup: markup,
  });
  if (res.ok) {
    room.posts.push({ chat_id: msg.chat.id, message_id: res.result.message_id, markup });
    room.notified = online(room);
  }
}

async function pollBot() {
  // Если Telegram API временно недоступен, не роняем сервер, а пробуем снова
  for (;;) {
    try {
      await tg('deleteWebhook', {});
      break;
    } catch (e) {
      console.error('Telegram API недоступен, повтор через 5 с:', e.cause?.code || e.message);
      await sleep(5000);
    }
  }
  let offset = 0;
  console.log('Бот запущен (long polling)');
  for (;;) {
    try {
      const r = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'inline_query', 'chosen_inline_result'] });
      for (const u of r.result || []) {
        offset = u.update_id + 1;
        handleUpdate(u).catch((e) => console.error('update error', e));
      }
      if (!r.ok) await sleep(3000);
    } catch (e) {
      console.error('poll error', e.message);
      await sleep(3000);
    }
  }
}

if (BOT_TOKEN) pollBot();
else console.warn('BOT_TOKEN не задан — бот отключён, работает только веб-часть');
