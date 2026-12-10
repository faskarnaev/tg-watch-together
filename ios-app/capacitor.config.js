// APP_URL — публичный HTTPS-адрес вашего сервера «Смотрим вместе» (его передаёт workflow при сборке)
const url = process.env.APP_URL;
if (!url || !/^https:\/\//.test(url)) throw new Error('Задайте APP_URL=https://ваш-сервер (нужен HTTPS)');

module.exports = {
  appId: process.env.APP_ID || 'com.example.smotrimvmeste',
  appName: 'Смотрим вместе',
  webDir: 'www',
  backgroundColor: '#0b0b12',
  server: { url, cleartext: false, allowNavigation: [new URL(url).host] },
  ios: { contentInset: 'never' },
};
