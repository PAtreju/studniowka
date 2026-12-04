'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { io } = require('socket.io-client');

// Osobny plik danych, żeby test nie nadpisał prawdziwych pytań
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gs-')), 'content.json');
fs.copyFileSync(path.join(__dirname, '..', 'data', 'content.json'), tmp);
process.env.DATA_FILE = tmp;
process.env.HOST_KEY = 'testkey';
const { server } = require('../server');

const emit = (s, ev, arg) => new Promise((r) => s.emit(ev, arg, r));
const nextState = (s, pred) => new Promise((r) => {
  const h = (st) => { if (pred(st)) { s.off('state', h); r(st); } };
  s.on('state', h);
});

test('serwer: HTTP + pełna runda przez Socket.IO', async (t) => {
  await new Promise((r) => server.listen(0, r));
  const url = `http://localhost:${server.address().port}`;
  const sockets = [];
  t.after(() => { sockets.forEach((s) => s.close()); server.close(); });
  const conn = () => { const s = io(url, { transports: ['websocket'] }); sockets.push(s); return s; };

  const info = await (await fetch(url + '/api/join-info')).json();
  assert.match(info.qr, /<svg/);
  assert.equal((await fetch(url + '/api/content')).status, 401);
  const content = await (await fetch(url + '/api/content', { headers: { 'x-host-key': 'testkey' } })).json();
  const bad = await fetch(url + '/api/content', { method: 'PUT', headers: { 'x-host-key': 'testkey', 'content-type': 'application/json' }, body: JSON.stringify({ quizzes: [{ title: 'x', questions: [{ text: '', answers: [] }] }] }) });
  assert.equal(bad.status, 400);
  for (const p of ['/', '/host', '/editor', '/style.css', '/socket.io/socket.io.js']) {
    assert.equal((await fetch(url + p)).status, 200, p);
  }

  const host = conn();
  assert.equal((await emit(host, 'host:auth', 'zły')).ok, false);
  assert.ok((await emit(host, 'host:auth', 'testkey')).ok);

  const p1 = conn();
  const p2 = conn();
  const j1 = await emit(p1, 'player:join', { name: 'Ola' });
  assert.ok(j1.ok);
  assert.equal((await emit(p2, 'player:join', { name: 'ola' })).ok, false);
  assert.ok((await emit(p2, 'player:join', { name: 'Kuba' })).ok);
  assert.equal((await emit(p1, 'host:cmd', { cmd: 'next' })).ok, false, 'gracz nie może sterować');

  const quiz = content.quizzes[0];
  assert.ok((await emit(host, 'host:cmd', { cmd: 'select', type: 'quiz', id: quiz.id })).ok);
  const q = nextState(p1, (s) => s.phase === 'question');
  await emit(host, 'host:cmd', { cmd: 'next' });
  const shown = (await q).question; // pytania i odpowiedzi są losowane – szukamy po treści
  const src = quiz.questions.find((x) => x.text === shown.text);
  const good = shown.options.indexOf(src.answers[src.correct]);
  const revealed = nextState(host, (s) => s.phase === 'reveal');
  assert.ok((await emit(p1, 'player:answer', good)).ok);
  assert.ok((await emit(p2, 'player:answer', (good + 1) % shown.options.length)).ok);
  const hs = await revealed;
  assert.equal(hs.reveal.total, 2);
  const lb = nextState(host, (s) => s.phase === 'leaderboard');
  await emit(host, 'host:cmd', { cmd: 'next' });
  assert.equal((await lb).leaderboard[0].name, 'Ola');

  // zdjęcia: tylko z kluczem, tylko prawdziwe obrazki, potem dostępne publicznie
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c40000000049454e44ae426082', 'hex');
  const up = (body, key = 'testkey', type = 'image/png') => fetch(url + '/api/images', { method: 'POST', headers: { 'x-host-key': key, 'content-type': type }, body });
  assert.equal((await up(png, 'zly')).status, 401);
  assert.equal((await up(Buffer.from('<svg onload=alert(1)>'), 'testkey', 'image/svg+xml')).status, 400);
  assert.equal((await up(Buffer.from('to nie obrazek'))).status, 400);
  const img = await (await up(png)).json();
  assert.match(img.name, /^[a-f0-9]{16}\.png$/);
  const got = await fetch(url + '/images/' + img.name);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(url + '/images/..%2Fcontent.json')).status, 404);
  const withImg = structuredClone(content);
  withImg.quizzes[0].questions[0].image = img.name;
  withImg.quizzes[0].questions[1].image = '../content.json';
  const put = await fetch(url + '/api/content', { method: 'PUT', headers: { 'x-host-key': 'testkey', 'content-type': 'application/json' }, body: JSON.stringify(withImg) });
  assert.equal(put.status, 200);
  const saved = await (await fetch(url + '/api/content', { headers: { 'x-host-key': 'testkey' } })).json();
  assert.equal(saved.quizzes[0].questions[0].image, img.name);
  assert.equal(saved.quizzes[0].questions[1].image, undefined, 'zła nazwa pliku jest odrzucana');

  // ponowne połączenie tym samym id zachowuje punkty
  p1.close();
  const p1b = conn();
  const back = await emit(p1b, 'player:join', { id: j1.id, name: 'Ola' });
  assert.ok(back.ok);
  assert.ok(back.state.you.score > 0);
});
