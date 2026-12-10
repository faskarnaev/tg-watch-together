// Вход по логину и паролю для тех, кто открывает приложение не из Telegram (iOS-приложение, браузер).
// Аккаунты лежат в JSON-файле, пароли — только в виде scrypt-хэша. Сессия — подписанный токен без состояния на сервере.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const LOGIN_RE = /^[A-Za-z0-9_.-]{3,24}$/;
const TOKEN_TTL = 90 * 24 * 3600 * 1000; // 90 дней
const hex = (n) => crypto.randomBytes(n).toString('hex');

export function createAuth({ dir, registerCode = '' }) {
  const file = path.join(dir, 'users.json');
  let db = { secret: hex(32), next: 1, users: {} }; // users: login(lowercase) → { id, login, name, salt, hash }

  try {
    db = { ...db, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    /* первого запуска файла ещё нет */
  }

  function save() {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
    fs.renameSync(tmp, file); // атомарно: файл не останется наполовину записанным
  }
  save();

  const hash = (password, salt) => crypto.scryptSync(password, salt, 32).toString('hex');
  const sign = (body) => crypto.createHmac('sha256', db.secret).update(body).digest('base64url');

  function makeToken(u) {
    const body = `${u.id}.${Date.now() + TOKEN_TTL}`;
    return `${body}.${sign(body)}`;
  }

  const view = (u, token) => ({ token, id: u.id, name: u.name, login: u.login });

  // Токен → пользователь в том же формате, что и у Telegram ({ id, first_name }). id веб-аккаунтов отрицательные,
  // чтобы не пересечься с настоящими id Telegram.
  function verify(token) {
    if (typeof token !== 'string') return null;
    const [id, exp, sig] = token.split('.');
    if (!id || !exp || !sig) return null;
    const want = sign(`${id}.${exp}`);
    const a = Buffer.from(want);
    const b = Buffer.from(sig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    if (Number(exp) < Date.now()) return null;
    const u = Object.values(db.users).find((x) => x.id === Number(id));
    return u ? { id: u.id, first_name: u.name } : null;
  }

  function register({ login, password, name, code }) {
    if (registerCode && code !== registerCode) return { error: 'Неверный код приглашения' };
    login = String(login ?? '').trim();
    password = String(password ?? '');
    name = String(name ?? '').trim().slice(0, 24) || login;
    if (!LOGIN_RE.test(login)) return { error: 'Логин: 3–24 символа, латиница, цифры и _ . -' };
    if (password.length < 6 || password.length > 72) return { error: 'Пароль: от 6 до 72 символов' };
    const key = login.toLowerCase();
    if (db.users[key]) return { error: 'Такой логин уже занят' };
    const salt = hex(16);
    const u = { id: -db.next++, login, name, salt, hash: hash(password, salt) };
    db.users[key] = u;
    save();
    return { ok: view(u, makeToken(u)) };
  }

  function login({ login, password }) {
    const u = db.users[String(login ?? '').trim().toLowerCase()];
    // Для несуществующего логина всё равно считаем хэш: время ответа не выдаёт, есть ли такой аккаунт
    const salt = u?.salt ?? '00'.repeat(16);
    const got = Buffer.from(hash(String(password ?? ''), salt), 'hex');
    const want = Buffer.from(u?.hash ?? '00'.repeat(32), 'hex');
    if (!u || !crypto.timingSafeEqual(got, want)) return { error: 'Неверный логин или пароль' };
    return { ok: view(u, makeToken(u)) };
  }

  return { register, login, verify, needCode: !!registerCode };
}

// Ограничитель попыток по ключу (IP): не больше max за окно
export function rateLimiter(max = 10, windowMs = 60_000) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    list.push(now);
    hits.set(key, list);
    if (hits.size > 5000) for (const [k, v] of hits) if (now - v.at(-1) > windowMs) hits.delete(k);
    return list.length <= max;
  };
}
