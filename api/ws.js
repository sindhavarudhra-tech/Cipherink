const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer, WebSocket } = require("ws");
const { Redis } = require("@upstash/redis");
const { drawFreshWords } = require("../data/words");

const redisUrl =
  process.env.STORAGE_REST_API_URL ||
  process.env.UPSTASH_REDIS_REST_URL ||
  process.env.KV_REST_API_URL;

const redisToken =
  process.env.STORAGE_REST_API_TOKEN ||
  process.env.UPSTASH_REDIS_REST_TOKEN ||
  process.env.KV_REST_API_TOKEN;

const redis =
  redisUrl && redisToken
    ? new Redis({ url: redisUrl, token: redisToken })
    : null;

const memoryRooms = new Map();
const clients = new Map(); // ws -> { sessionId, roomCode }
const wss = new WebSocketServer({ noServer: true });

function roomKey(code) {
  return `cipherink:room:${code}`;
}

async function getRoom(code) {
  if (!code) return null;
  if (redis) {
    return await redis.get(roomKey(code));
  }
  return memoryRooms.get(code) || null;
}

async function saveRoom(room) {
  if (!room || !room.code) return;
  if (redis) {
    await redis.set(roomKey(room.code), room, { ex: 60 * 60 * 6 });
  } else {
    memoryRooms.set(room.code, room);
  }
}

async function deleteRoom(code) {
  if (!code) return;
  if (redis) {
    await redis.del(roomKey(code));
  } else {
    memoryRooms.delete(code);
  }
}

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 5; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function createBoard(usedWordsArray, startingTeamChoice) {
  const startingTeam =
    startingTeamChoice === "red" || startingTeamChoice === "blue"
      ? startingTeamChoice
      : Math.random() < 0.5
      ? "red"
      : "blue";
  const secondTeam = startingTeam === "red" ? "blue" : "red";

  const { picked: words, usedWords } = drawFreshWords(usedWordsArray, 25);
  const roles = [
    ...Array(9).fill(startingTeam),
    ...Array(8).fill(secondTeam),
    ...Array(7).fill("neutral"),
    "assassin"
  ];
  const shuffledRoles = shuffleArray(roles);

  const cards = words.map((word, index) => ({
    index,
    word,
    type: shuffledRoles[index],
    revealed: false
  }));

  return { cards, startingTeam, usedWords };
}

function getComputedTimeLeft(room) {
  if (!room || room.phase !== "drawing" || !room.drawEndsAt) return 0;
  return Math.max(0, Math.ceil((room.drawEndsAt - Date.now()) / 1000));
}

function checkAndApplyExpiredDrawTurn(room) {
  if (!room || room.phase !== "drawing") return false;
  const remaining = getComputedTimeLeft(room);
  room.timeLeft = remaining;

  if (remaining <= 0) {
    const expiredTeam = room.turnTeam;
    const nextTeam = expiredTeam === "red" ? "blue" : "red";
    const drawSeconds = Number(room.settings.drawTime) || 45;

    room.currentStrokes = [];
    room.clueNumber = null;
    room.guessesRemaining = 0;
    room.phase = "drawing";
    room.turnTeam = nextTeam;
    room.timeLeft = drawSeconds;
    room.drawEndsAt = Date.now() + drawSeconds * 1000;
    room.lastNotice = `Time ran out! ${expiredTeam === "red" ? "CRIMSON" : "COBALT"}'s turn cancelled — ${nextTeam === "red" ? "CRIMSON" : "COBALT"} Spymaster is now drawing.`;
    return true;
  }
  return false;
}

function beginDrawingTurn(room, team) {
  const drawSeconds = Number(room.settings.drawTime) || 45;
  room.phase = "drawing";
  room.turnTeam = team;
  room.currentStrokes = [];
  room.clueNumber = null;
  room.guessesRemaining = 0;
  room.timeLeft = drawSeconds;
  room.drawEndsAt = Date.now() + drawSeconds * 1000;
}

function sanitizeRoomForPlayer(room, sessionId) {
  const player = room.players.find((p) => p.id === sessionId);
  const isSpymaster = player && player.role === "spymaster";
  const isGameOver = room.phase === "gameover";
  const timeLeft = room.phase === "drawing" ? getComputedTimeLeft(room) : 0;

  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    settings: room.settings,
    players: room.players,
    turnTeam: room.turnTeam,
    timeLeft,
    clueNumber: room.clueNumber,
    guessesRemaining: room.guessesRemaining,
    winner: room.winner,
    winReason: room.winReason,
    strokes:
      room.phase === "guessing" ||
      isGameOver ||
      (room.phase === "drawing" && isSpymaster && player.team === room.turnTeam)
        ? room.currentStrokes
        : [],
    board: room.board.map((card) => ({
      index: card.index,
      word: card.word,
      revealed: card.revealed,
      type: card.revealed || isSpymaster || isGameOver ? card.type : "hidden"
    })),
    scores: {
      red: room.board.filter((c) => c.type === "red" && !c.revealed).length,
      blue: room.board.filter((c) => c.type === "blue" && !c.revealed).length
    }
  };
}

function sendJson(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function broadcastRoom(room, noticeMessage = null) {
  for (const [sock, meta] of clients.entries()) {
    if (meta.roomCode === room.code && sock.readyState === WebSocket.OPEN) {
      sendJson(sock, {
        type: "room_state",
        state: sanitizeRoomForPlayer(room, meta.sessionId)
      });
      if (noticeMessage) {
        sendJson(sock, { type: "error_msg", message: noticeMessage });
      }
    }
  }
}

function checkWinCondition(room) {
  const redLeft = room.board.filter((c) => c.type === "red" && !c.revealed).length;
  const blueLeft = room.board.filter((c) => c.type === "blue" && !c.revealed).length;

  if (redLeft === 0) {
    room.phase = "gameover";
    room.winner = "red";
    room.winReason = "Crimson Team uncovered all their agents!";
    room.drawEndsAt = null;
    return true;
  }
  if (blueLeft === 0) {
    room.phase = "gameover";
    room.winner = "blue";
    room.winReason = "Cobalt Team uncovered all their agents!";
    room.drawEndsAt = null;
    return true;
  }
  return false;
}

wss.on("connection", (ws) => {
  const sessionId = `sess_${Math.random().toString(36).slice(2, 12)}`;
  clients.set(ws, { sessionId, roomCode: null });
  sendJson(ws, { type: "session_init", sessionId });

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }

    const meta = clients.get(ws);
    if (!meta) return;
    const activeSessionId = msg.sessionId || meta.sessionId;
    meta.sessionId = activeSessionId;

    if (msg.type === "create_room") {
      const cleanName = (msg.nickname || "").trim().slice(0, 18);
      if (!cleanName) {
        return sendJson(ws, { type: "error_msg", message: "Enter a nickname first." });
      }

      let code = generateRoomCode();
      while (await getRoom(code)) {
        code = generateRoomCode();
      }

      const room = {
        code,
        hostId: activeSessionId,
        phase: "lobby",
        settings: {
          drawTime: 45,
          inkLimit: "1600",
          startingTeam: "random"
        },
        players: [
          {
            id: activeSessionId,
            name: cleanName,
            team: "red",
            role: "spymaster"
          }
        ],
        usedWords: [],
        board: [],
        turnTeam: "red",
        timeLeft: 45,
        drawEndsAt: null,
        currentStrokes: [],
        clueNumber: null,
        guessesRemaining: 0,
        winner: null,
        winReason: ""
      };

      meta.roomCode = code;
      await saveRoom(room);
      sendJson(ws, { type: "joined_session", sessionId: activeSessionId, code });
      await broadcastRoom(room);
      return;
    }

    if (msg.type === "join_room") {
      const cleanCode = (msg.code || "").trim().toUpperCase();
      const cleanName = (msg.nickname || "").trim().slice(0, 18);
      if (!cleanName) {
        return sendJson(ws, { type: "error_msg", message: "Enter a nickname first." });
      }

      const room = await getRoom(cleanCode);
      if (!room) {
        return sendJson(ws, { type: "error_msg", message: "Room not found or already closed." });
      }
      if (room.players.length >= 12) {
        return sendJson(ws, { type: "error_msg", message: "Room is full (max 12)." });
      }
      if (room.phase !== "lobby") {
        return sendJson(ws, { type: "error_msg", message: "Game already in progress." });
      }

      const redCount = room.players.filter((p) => p.team === "red").length;
      const blueCount = room.players.filter((p) => p.team === "blue").length;
      const team = redCount <= blueCount ? "red" : "blue";

      room.players = room.players.filter((p) => p.id !== activeSessionId);
      room.players.push({
        id: activeSessionId,
        name: cleanName,
        team,
        role: "guesser"
      });

      meta.roomCode = cleanCode;
      await saveRoom(room);
      sendJson(ws, { type: "joined_session", sessionId: activeSessionId, code: cleanCode });
      await broadcastRoom(room);
      return;
    }

    if (msg.type === "rejoin_room") {
      const cleanCode = (msg.code || "").trim().toUpperCase();
      const room = await getRoom(cleanCode);
      if (!room) return;
      const existing = room.players.find((p) => p.id === activeSessionId);
      if (!existing) return;

      meta.roomCode = cleanCode;
      checkAndApplyExpiredDrawTurn(room);
      await saveRoom(room);
      sendJson(ws, {
        type: "room_state",
        state: sanitizeRoomForPlayer(room, activeSessionId)
      });
      return;
    }

    const room = await getRoom(meta.roomCode);
    if (!room) return;

    const expiredNow = checkAndApplyExpiredDrawTurn(room);
    if (expiredNow) {
      const notice = room.lastNotice;
      room.lastNotice = null;
      await saveRoom(room);
      await broadcastRoom(room, notice);
      return;
    }

    const player = room.players.find((p) => p.id === activeSessionId);
    if (!player) return;

    if (msg.type === "select_seat" && room.phase === "lobby") {
      if (msg.role === "spymaster") {
        const existingSpy = room.players.find(
          (p) => p.team === msg.team && p.role === "spymaster" && p.id !== activeSessionId
        );
        if (existingSpy) {
          return sendJson(ws, { type: "error_msg", message: "That team already has a Spymaster." });
        }
      }
      player.team = msg.team;
      player.role = msg.role;
      await saveRoom(room);
      await broadcastRoom(room);
      return;
    }

    if (msg.type === "update_settings" && room.hostId === activeSessionId && room.phase === "lobby") {
      const validInkLimits = ["900", "1600", "2800", "unlimited"];
      const incomingInk = String(msg.settings?.inkLimit ?? room.settings.inkLimit);

      room.settings = {
        drawTime: [30, 45, 60, 90].includes(Number(msg.settings?.drawTime))
          ? Number(msg.settings.drawTime)
          : room.settings.drawTime,
        inkLimit: validInkLimits.includes(incomingInk) ? incomingInk : room.settings.inkLimit,
        startingTeam: ["random", "red", "blue"].includes(msg.settings?.startingTeam)
          ? msg.settings.startingTeam
          : room.settings.startingTeam
      };
      await saveRoom(room);
      await broadcastRoom(room);
      return;
    }

    if (msg.type === "start_game" && room.hostId === activeSessionId && room.phase === "lobby") {
      const redSpy = room.players.filter((p) => p.team === "red" && p.role === "spymaster");
      const redGuess = room.players.filter((p) => p.team === "red" && p.role === "guesser");
      const blueSpy = room.players.filter((p) => p.team === "blue" && p.role === "spymaster");
      const blueGuess = room.players.filter((p) => p.team === "blue" && p.role === "guesser");

      if (redSpy.length !== 1 || blueSpy.length !== 1 || redGuess.length < 1 || blueGuess.length < 1) {
        return sendJson(ws, {
          type: "error_msg",
          message: "Need 1 Spymaster and at least 1 Guesser on both Red and Blue teams."
        });
      }

      const { cards, startingTeam, usedWords } = createBoard(
        room.usedWords,
        room.settings.startingTeam
      );
      room.board = cards;
      room.usedWords = usedWords;
      room.winner = null;
      room.winReason = "";
      beginDrawingTurn(room, startingTeam);

      await saveRoom(room);
      await broadcastRoom(room);
      return;
    }

    if (msg.type === "submit_clue") {
      if (room.phase !== "drawing" || getComputedTimeLeft(room) <= 0) return;
      if (player.team !== room.turnTeam || player.role !== "spymaster") return;

      const parsedClue = Math.max(0, Math.min(9, Number(msg.clueNumber) || 1));
      room.currentStrokes = Array.isArray(msg.strokes) ? msg.strokes : [];
      room.clueNumber = parsedClue;
      room.guessesRemaining = parsedClue === 0 ? 99 : parsedClue + 1;
      room.phase = "guessing";
      room.drawEndsAt = null;

      await saveRoom(room);
      await broadcastRoom(room);
      return;
    }

    if (msg.type === "guess_card") {
      if (room.phase !== "guessing") return;
      if (player.team !== room.turnTeam || player.role !== "guesser") return;

      const card = room.board[msg.index];
      if (!card || card.revealed) return;

      card.revealed = true;

      if (card.type === "assassin") {
        room.phase = "gameover";
        room.winner = room.turnTeam === "red" ? "blue" : "red";
        room.winReason = `${room.turnTeam === "red" ? "CRIMSON" : "COBALT"} Team triggered the Assassin!`;
        room.currentStrokes = [];
        room.drawEndsAt = null;
        await saveRoom(room);
        await broadcastRoom(room);
        return;
      }

      if (checkWinCondition(room)) {
        room.currentStrokes = [];
        await saveRoom(room);
        await broadcastRoom(room);
        return;
      }

      if (card.type !== room.turnTeam) {
        beginDrawingTurn(room, room.turnTeam === "red" ? "blue" : "red");
        await saveRoom(room);
        await broadcastRoom(room);
        return;
      }

      room.guessesRemaining -= 1;
      if (room.guessesRemaining <= 0) {
        beginDrawingTurn(room, room.turnTeam === "red" ? "blue" : "red");
      }

      await saveRoom(room);
      await broadcastRoom(room);
      return;
    }

    if (msg.type === "end_guessing") {
      if (room.phase !== "guessing") return;
      if (player.team !== room.turnTeam || player.role !== "guesser") return;

      beginDrawingTurn(room, room.turnTeam === "red" ? "blue" : "red");
      await saveRoom(room);
      await broadcastRoom(room);
      return;
    }

    if (msg.type === "play_again" && room.hostId === activeSessionId) {
      const shuffled = shuffleArray(room.players);
      const half = Math.ceil(shuffled.length / 2);

      shuffled.forEach((p, idx) => {
        p.team = idx < half ? "red" : "blue";
        p.role = idx === 0 || idx === half ? "spymaster" : "guesser";
      });

      room.phase = "lobby";
      room.board = [];
      room.currentStrokes = [];
      room.drawEndsAt = null;
      room.winner = null;
      room.winReason = "";
      await saveRoom(room);
      await broadcastRoom(room);
    }
  });

  ws.on("close", async () => {
    const meta = clients.get(ws);
    clients.delete(ws);
    if (!meta || !meta.roomCode) return;

    const stillConnected = Array.from(clients.values()).some(
      (c) => c.roomCode === meta.roomCode && c.sessionId === meta.sessionId
    );
    if (stillConnected) return;

    const room = await getRoom(meta.roomCode);
    if (!room) return;

    room.players = room.players.filter((p) => p.id !== meta.sessionId);
    if (room.players.length === 0) {
      await deleteRoom(room.code);
      return;
    }

    if (room.hostId === meta.sessionId) {
      room.hostId = room.players[0].id;
    }

    if (room.phase !== "lobby" && room.phase !== "gameover") {
      const valid =
        room.players.some((p) => p.team === "red" && p.role === "spymaster") &&
        room.players.some((p) => p.team === "red" && p.role === "guesser") &&
        room.players.some((p) => p.team === "blue" && p.role === "spymaster") &&
        room.players.some((p) => p.team === "blue" && p.role === "guesser");

      if (!valid) {
        room.phase = "lobby";
        room.board = [];
        room.currentStrokes = [];
        room.drawEndsAt = null;
        await saveRoom(room);
        await broadcastRoom(room, "A key player left—returned to lobby.");
        return;
      }
    }

    await saveRoom(room);
    await broadcastRoom(room);
  });
});

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

const server = http.createServer((req, res) => {
  const cleanUrl = (req.url || "/").split("?")[0];
  if (cleanUrl === "/ws") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("CIPHERINK WebSocket Function active");
    return;
  }

  const publicDir = path.join(__dirname, "..", "public");
  const relPath = cleanUrl === "/" ? "index.html" : cleanUrl.replace(/^\/+/, "");
  const filePath = path.normalize(path.join(publicDir, relPath));

  if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    const indexHtml = path.join(publicDir, "index.html");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    fs.createReadStream(indexHtml).pipe(res);
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
});

server.on("upgrade", (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
});

if (require.main === module || process.env.VERCEL) {
  const port = process.env.PORT || 3000;
  server.listen(port, () => {
    console.log(`CIPHERINK listening on ${port}`);
  });
}

module.exports = server;