const express = require('express');
const http = require('http');
const path = require('path');
const cors = require('cors');
const { Server } = require('socket.io');

const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname, '../mobile/www')));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*', methods: ['GET', 'POST'] } });

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const rooms = new Map();
const quickMatchQueue = [];

app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size }));

function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? makeCode() : code;
}

function normalize(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, ' ');
}

function isFormatValid(word, letter) {
  const n = normalize(word);
  if (n.length < 2) return false;
  if (n[0].toUpperCase() !== letter) return false;
  if (/\d/.test(n)) return false;
  if (/^(.)\1+$/.test(n.replace(/[\s-]/g, ''))) return false;
  // Require at least one vowel in words >= 4 chars (catches keyboard mash like "xdfg")
  const alphaOnly = n.replace(/[^a-z]/g, '');
  if (alphaOnly.length >= 4 && !/[aeiouy]/.test(alphaOnly)) return false;
  return true;
}

function computeRoundBreakdown(room) {
  const counts = {};
  const totalPlayers = room.players.size;
  const majorityThreshold = Math.floor(totalPlayers / 2) + 1;

  for (const cat of room.categories) {
    counts[cat] = {};
    for (const p of room.players.values()) {
      const raw = p.answers[cat] || '';
      const key = `${p.id}:${cat}`;
      const flagCount = room.flags[key] ? room.flags[key].size : 0;
      const flaggedOut = totalPlayers >= 2 && flagCount >= majorityThreshold;
      const valid = !flaggedOut && isFormatValid(raw, room.currentLetter);

      if (valid) {
        const norm = normalize(raw);
        counts[cat][norm] = (counts[cat][norm] || 0) + 1;
      }
    }
  }

  const breakdown = [];
  for (const p of room.players.values()) {
    let roundScore = 0;
    const cells = {};
    for (const cat of room.categories) {
      const raw = p.answers[cat] || '';
      const key = `${p.id}:${cat}`;
      const flaggers = room.flags[key] ? [...room.flags[key]] : [];
      const flaggedOut = totalPlayers >= 2 && flaggers.length >= majorityThreshold;
      const formatOk = isFormatValid(raw, room.currentLetter);
      const valid = !flaggedOut && formatOk;

      let status = 'invalid';
      let pts = 0;
      if (!raw.trim()) {
        status = 'blank';
      } else if (flaggedOut) {
        status = 'flagged';
      } else if (!formatOk) {
        status = 'invalid';
      } else {
        const norm = normalize(raw);
        if (counts[cat][norm] === 1) {
          status = 'unique';
          pts = 10;
        } else {
          status = 'shared';
          pts = 5;
        }
      }
      roundScore += pts;
      cells[cat] = {
        raw: raw.trim(),
        pts,
        status,
        flagCount: flaggers.length,
        majorityThreshold,
        flaggers
      };
    }

    breakdown.push({
      id: p.id,
      name: p.name,
      initials: p.initials,
      color: p.color,
      roundScore,
      baseScore: p.baseScore || 0,
      totalScore: (p.baseScore || 0) + roundScore,
      cells
    });
  }

  return breakdown;
}

function getPlayersPublic(room) {
  return [...room.players.values()].map(p => ({
    id: p.id,
    name: p.name,
    initials: p.initials,
    color: p.color,
    score: p.score,
    locked: p.locked,
    isHost: room.hostId === p.id
  }));
}

function startRound(room) {
  if (room.timer) clearInterval(room.timer);
  room.currentRound += 1;
  room.urgentTriggered = false;
  room.flags = {};

  const available = ALPHABET.filter(l => !room.usedLetters.includes(l));
  const letter = (available.length ? available : ALPHABET)[Math.floor(Math.random() * (available.length || ALPHABET.length))];
  room.usedLetters.push(letter);
  room.currentLetter = letter;
  room.timeLeft = room.roundDuration;
  room.state = 'playing';

  for (const p of room.players.values()) {
    p.answers = {};
    p.locked = false;
    p.baseScore = p.score;
  }

  io.to(room.code).emit('round_start', {
    round: room.currentRound,
    totalRounds: room.totalRounds,
    letter,
    duration: room.roundDuration,
    categories: room.categories
  });

  room.timer = setInterval(() => {
    room.timeLeft -= 1;
    io.to(room.code).emit('timer_tick', { timeLeft: room.timeLeft });
    if (room.timeLeft <= 0) finishRound(room);
  }, 1000);
}

function emitReviewUpdate(room) {
  const breakdown = computeRoundBreakdown(room);
  for (const row of breakdown) {
    const p = room.players.get(row.id);
    if (p) p.score = row.totalScore;
  }
  io.to(room.code).emit('round_results', {
    round: room.currentRound,
    totalRounds: room.totalRounds,
    letter: room.currentLetter,
    breakdown,
    isFinal: room.currentRound >= room.totalRounds
  });
}

function finishRound(room) {
  if (room.timer) { clearInterval(room.timer); room.timer = null; }
  room.state = 'results';
  emitReviewUpdate(room);
}

const BADGE_COLORS = ['#D9381E', '#1D6F42', '#1E40AF', '#B45309', '#6D28D9', '#0F766E'];

function makeInitials(name) {
  const parts = String(name || 'P').trim().split(/\s+/);
  return parts.length >= 2
    ? (parts[0][0] + parts[1][0]).toUpperCase()
    : parts[0].slice(0, 2).toUpperCase();
}

io.on('connection', (socket) => {
  socket.on('create_room', ({ name, totalRounds = 5, roundDuration = 45, categories = ['name', 'place', 'animal', 'thing'] }) => {
    const code = makeCode();
    const cleanName = String(name || 'Host').trim().slice(0, 18) || 'Host';
    const room = {
      code,
      hostId: socket.id,
      totalRounds: Math.min(10, Math.max(1, Number(totalRounds) || 5)),
      roundDuration: Math.min(120, Math.max(20, Number(roundDuration) || 45)),
      categories: Array.isArray(categories) && categories.length ? categories : ['name', 'place', 'animal', 'thing'],
      currentRound: 0,
      usedLetters: [],
      currentLetter: 'A',
      timeLeft: 45,
      state: 'lobby',
      timer: null,
      flags: {},
      players: new Map()
    };
    room.players.set(socket.id, {
      id: socket.id,
      name: cleanName,
      initials: makeInitials(cleanName),
      color: BADGE_COLORS[0],
      score: 0,
      baseScore: 0,
      answers: {},
      locked: false
    });
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.emit('room_joined', {
      code,
      players: getPlayersPublic(room),
      isHost: true,
      settings: { totalRounds: room.totalRounds, roundDuration: room.roundDuration, categories: room.categories }
    });
  });

  socket.on('join_room', ({ code, name }) => {
    const clean = String(code || '').trim().toUpperCase();
    const room = rooms.get(clean);
    if (!room) return socket.emit('error_msg', { message: `Room "${clean}" not found.` });
    if (room.players.size >= 8) return socket.emit('error_msg', { message: 'Room is full (max 8 players).' });
    const cleanName = String(name || 'Player').trim().slice(0, 18) || 'Player';
    room.players.set(socket.id, {
      id: socket.id,
      name: cleanName,
      initials: makeInitials(cleanName),
      color: BADGE_COLORS[room.players.size % BADGE_COLORS.length],
      score: 0,
      baseScore: 0,
      answers: {},
      locked: false
    });
    socket.join(clean);
    socket.data.roomCode = clean;
    io.to(clean).emit('room_updated', { code: clean, players: getPlayersPublic(room) });
    socket.emit('room_joined', {
      code: clean,
      players: getPlayersPublic(room),
      isHost: room.hostId === socket.id,
      settings: { totalRounds: room.totalRounds, roundDuration: room.roundDuration, categories: room.categories }
    });
  });

  socket.on('quick_match', ({ name }) => {
    const cleanName = String(name || 'Player').trim().slice(0, 18) || 'Player';
    const existing = quickMatchQueue.findIndex(q => q.socket.id === socket.id);
    if (existing !== -1) return;
    quickMatchQueue.push({ socket, name: cleanName });
    socket.emit('queue_status', { waiting: quickMatchQueue.length });

    if (quickMatchQueue.length >= 2) {
      const batch = quickMatchQueue.splice(0, Math.min(4, quickMatchQueue.length));
      const code = makeCode();
      const room = {
        code,
        hostId: batch[0].socket.id,
        totalRounds: 5,
        roundDuration: 45,
        categories: ['name', 'place', 'animal', 'thing'],
        currentRound: 0,
        usedLetters: [],
        currentLetter: 'A',
        timeLeft: 45,
        state: 'lobby',
        timer: null,
        flags: {},
        players: new Map()
      };
      batch.forEach((entry, idx) => {
        room.players.set(entry.socket.id, {
          id: entry.socket.id,
          name: entry.name,
          initials: makeInitials(entry.name),
          color: BADGE_COLORS[idx % BADGE_COLORS.length],
          score: 0,
          baseScore: 0,
          answers: {},
          locked: false
        });
        entry.socket.join(code);
        entry.socket.data.roomCode = code;
      });
      rooms.set(code, room);
      io.to(code).emit('room_joined', {
        code,
        players: getPlayersPublic(room),
        isHost: false,
        settings: { totalRounds: room.totalRounds, roundDuration: room.roundDuration, categories: room.categories }
      });
      startRound(room);
    }
  });

  socket.on('start_game', () => {
    const room = rooms.get(socket.data.roomCode);
    if (room && room.hostId === socket.id) {
      room.currentRound = 0;
      room.usedLetters = [];
      for (const p of room.players.values()) p.score = 0;
      startRound(room);
    }
  });

  socket.on('next_round', () => {
    const room = rooms.get(socket.data.roomCode);
    if (room && room.hostId === socket.id && room.currentRound < room.totalRounds) {
      startRound(room);
    }
  });

  socket.on('submit_answers', ({ answers }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.state !== 'playing') return;
    const player = room.players.get(socket.id);
    if (!player) return;
    player.answers = answers || {};
    player.locked = true;
    io.to(room.code).emit('player_locked', { id: socket.id, name: player.name, players: getPlayersPublic(room) });

    const allLocked = [...room.players.values()].every(p => p.locked);
    if (allLocked) {
      finishRound(room);
    } else if (!room.urgentTriggered && room.timeLeft > 10) {
      room.urgentTriggered = true;
      room.timeLeft = 10;
      io.to(room.code).emit('urgent_countdown', { triggeredBy: player.name, timeLeft: 10 });
    }
  });

  // Live peer review: players can flag a questionable answer during results
  socket.on('toggle_flag', ({ targetPlayerId, category }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.state !== 'results') return;
    const target = room.players.get(targetPlayerId);
    if (!target || !(target.answers[category] || '').trim()) return;

    const key = `${targetPlayerId}:${category}`;
    if (!room.flags[key]) room.flags[key] = new Set();
    if (room.flags[key].has(socket.id)) {
      room.flags[key].delete(socket.id);
    } else {
      room.flags[key].add(socket.id);
    }
    emitReviewUpdate(room);
  });

  socket.on('disconnect', () => {
    const idx = quickMatchQueue.findIndex(q => q.socket.id === socket.id);
    if (idx !== -1) quickMatchQueue.splice(idx, 1);
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    room.players.delete(socket.id);
    if (room.players.size === 0) {
      if (room.timer) clearInterval(room.timer);
      rooms.delete(room.code);
    } else {
      if (room.hostId === socket.id) room.hostId = room.players.keys().next().value;
      io.to(room.code).emit('room_updated', { code: room.code, players: getPlayersPublic(room) });
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`NPAT World server listening on port ${PORT}`));
