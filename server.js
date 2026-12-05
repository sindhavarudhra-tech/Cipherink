const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const { drawFreshWords } = require("./data/words");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

app.use(express.static(path.join(__dirname, "public")));

const rooms = new Map();

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 5; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function createBoard(usedWords, startingTeamChoice) {
  const startingTeam =
    startingTeamChoice === "red" || startingTeamChoice === "blue"
      ? startingTeamChoice
      : Math.random() < 0.5
      ? "red"
      : "blue";
  const secondTeam = startingTeam === "red" ? "blue" : "red";

  const words = drawFreshWords(usedWords, 25);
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

  return { cards, startingTeam };
}

function clearTurnTimer(room) {
  if (room && room.timerInterval) {
    clearInterval(room.timerInterval);
    room.timerInterval = null;
  }
}

function sanitizeRoomForPlayer(room, socketId) {
  const player = room.players.get(socketId);
  const isSpymaster = player && player.role === "spymaster";
  const isGameOver = room.phase === "gameover";

  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    settings: room.settings,
    players: Array.from(room.players.values()),
    turnTeam: room.turnTeam,
    timeLeft: room.timeLeft,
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

function broadcastRoom(room) {
  for (const socketId of room.players.keys()) {
    io.to(socketId).emit("room_state", sanitizeRoomForPlayer(room, socketId));
  }
}

function cancelTurnAndPassToOpponent(room) {
  clearTurnTimer(room);
  const expiredTeam = room.turnTeam;
  const nextTeam = expiredTeam === "red" ? "blue" : "red";
  const expiredLabel = expiredTeam === "red" ? "CRIMSON" : "COBALT";
  const nextLabel = nextTeam === "red" ? "CRIMSON" : "COBALT";

  room.currentStrokes = [];
  room.clueNumber = null;
  room.guessesRemaining = 0;
  room.phase = "drawing";
  room.turnTeam = nextTeam;

  startDrawingPhase(room, nextTeam);
  io.to(room.code).emit(
    "error_msg",
    `Time ran out! ${expiredLabel}'s turn cancelled — ${nextLabel} Spymaster is now drawing.`
  );
}

function startDrawingPhase(room, team) {
  clearTurnTimer(room);
  room.phase = "drawing";
  room.turnTeam = team;
  room.currentStrokes = [];
  room.clueNumber = null;
  room.guessesRemaining = 0;
  room.timeLeft = Number(room.settings.drawTime) || 45;

  broadcastRoom(room);

  const scheduledTeam = team;
  room.timerInterval = setInterval(() => {
    if (!room || room.phase !== "drawing" || room.turnTeam !== scheduledTeam) {
      clearTurnTimer(room);
      return;
    }

    room.timeLeft -= 1;

    if (room.timeLeft <= 0) {
      cancelTurnAndPassToOpponent(room);
      return;
    }

    io.to(room.code).emit("timer_tick", room.timeLeft);
  }, 1000);
}

function lockInClue(room, clueNumber, strokes) {
  if (!room || room.phase !== "drawing" || room.timeLeft <= 0) return;
  clearTurnTimer(room);
  const parsedClue = Math.max(0, Math.min(9, Number(clueNumber) || 1));
  room.currentStrokes = Array.isArray(strokes) ? strokes : room.currentStrokes;
  room.clueNumber = parsedClue;
  room.guessesRemaining = parsedClue === 0 ? 99 : parsedClue + 1;
  room.phase = "guessing";
  broadcastRoom(room);
}

function checkWinCondition(room) {
  const redLeft = room.board.filter((c) => c.type === "red" && !c.revealed).length;
  const blueLeft = room.board.filter((c) => c.type === "blue" && !c.revealed).length;

  if (redLeft === 0) {
    room.phase = "gameover";
    room.winner = "red";
    room.winReason = "Crimson Team uncovered all their agents!";
    return true;
  }
  if (blueLeft === 0) {
    room.phase = "gameover";
    room.winner = "blue";
    room.winReason = "Cobalt Team uncovered all their agents!";
    return true;
  }
  return false;
}

io.on("connection", (socket) => {
  socket.on("create_room", ({ nickname }) => {
    const cleanName = (nickname || "").trim().slice(0, 18);
    if (!cleanName) return socket.emit("error_msg", "Enter a nickname first.");

    const code = generateRoomCode();
    const room = {
      code,
      hostId: socket.id,
      phase: "lobby",
      settings: {
        drawTime: 45,
        inkLimit: "1600",
        startingTeam: "random"
      },
      players: new Map(),
      usedWords: new Set(),
      board: [],
      turnTeam: "red",
      timeLeft: 45,
      timerInterval: null,
      currentStrokes: [],
      clueNumber: null,
      guessesRemaining: 0,
      winner: null,
      winReason: ""
    };

    room.players.set(socket.id, {
      id: socket.id,
      name: cleanName,
      team: "red",
      role: "spymaster"
    });

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    broadcastRoom(room);
  });

  socket.on("join_room", ({ code, nickname }) => {
    const cleanCode = (code || "").trim().toUpperCase();
    const cleanName = (nickname || "").trim().slice(0, 18);
    if (!cleanName) return socket.emit("error_msg", "Enter a nickname first.");

    const room = rooms.get(cleanCode);
    if (!room) return socket.emit("error_msg", "Room not found or already closed.");
    if (room.players.size >= 12) return socket.emit("error_msg", "Room is full (max 12).");
    if (room.phase !== "lobby") {
      return socket.emit("error_msg", "Game already in progress.");
    }

    const redCount = Array.from(room.players.values()).filter((p) => p.team === "red").length;
    const blueCount = Array.from(room.players.values()).filter((p) => p.team === "blue").length;
    const team = redCount <= blueCount ? "red" : "blue";

    room.players.set(socket.id, {
      id: socket.id,
      name: cleanName,
      team,
      role: "guesser"
    });

    socket.join(cleanCode);
    socket.data.roomCode = cleanCode;
    broadcastRoom(room);
  });

  socket.on("select_seat", ({ team, role }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "lobby") return;
    const player = room.players.get(socket.id);
    if (!player) return;

    if (role === "spymaster") {
      const existingSpy = Array.from(room.players.values()).find(
        (p) => p.team === team && p.role === "spymaster" && p.id !== socket.id
      );
      if (existingSpy) {
        return socket.emit("error_msg", "That team already has a Spymaster.");
      }
    }

    player.team = team;
    player.role = role;
    broadcastRoom(room);
  });

  socket.on("update_settings", (newSettings) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id || room.phase !== "lobby") return;

    const validInkLimits = ["900", "1600", "2800", "unlimited"];
    const incomingInk = String(newSettings.inkLimit);

    room.settings = {
      drawTime: [30, 45, 60, 90].includes(Number(newSettings.drawTime))
        ? Number(newSettings.drawTime)
        : room.settings.drawTime,
      inkLimit: validInkLimits.includes(incomingInk)
        ? incomingInk
        : room.settings.inkLimit,
      startingTeam: ["random", "red", "blue"].includes(newSettings.startingTeam)
        ? newSettings.startingTeam
        : room.settings.startingTeam
    };
    broadcastRoom(room);
  });

  socket.on("start_game", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id || room.phase !== "lobby") return;

    const players = Array.from(room.players.values());
    const redSpy = players.filter((p) => p.team === "red" && p.role === "spymaster");
    const redGuess = players.filter((p) => p.team === "red" && p.role === "guesser");
    const blueSpy = players.filter((p) => p.team === "blue" && p.role === "spymaster");
    const blueGuess = players.filter((p) => p.team === "blue" && p.role === "guesser");

    if (
      redSpy.length !== 1 ||
      blueSpy.length !== 1 ||
      redGuess.length < 1 ||
      blueGuess.length < 1
    ) {
      return socket.emit(
        "error_msg",
        "Need 1 Spymaster and at least 1 Guesser on both Red and Blue teams."
      );
    }

    const { cards, startingTeam } = createBoard(room.usedWords, room.settings.startingTeam);
    room.board = cards;
    room.winner = null;
    room.winReason = "";
    startDrawingPhase(room, startingTeam);
  });

  socket.on("submit_clue", ({ clueNumber, strokes }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "drawing" || room.timeLeft <= 0) return;
    const player = room.players.get(socket.id);
    if (!player || player.team !== room.turnTeam || player.role !== "spymaster") return;

    lockInClue(room, clueNumber, strokes);
  });

  socket.on("guess_card", ({ index }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "guessing") return;
    const player = room.players.get(socket.id);
    if (!player || player.team !== room.turnTeam || player.role !== "guesser") return;

    const card = room.board[index];
    if (!card || card.revealed) return;

    card.revealed = true;

    if (card.type === "assassin") {
      clearTurnTimer(room);
      room.phase = "gameover";
      room.winner = room.turnTeam === "red" ? "blue" : "red";
      const loserLabel = room.turnTeam === "red" ? "CRIMSON" : "COBALT";
      room.winReason = `${loserLabel} Team triggered the Assassin!`;
      room.currentStrokes = [];
      return broadcastRoom(room);
    }

    if (checkWinCondition(room)) {
      clearTurnTimer(room);
      room.currentStrokes = [];
      return broadcastRoom(room);
    }

    if (card.type !== room.turnTeam) {
      const nextTeam = room.turnTeam === "red" ? "blue" : "red";
      return startDrawingPhase(room, nextTeam);
    }

    room.guessesRemaining -= 1;
    if (room.guessesRemaining <= 0) {
      const nextTeam = room.turnTeam === "red" ? "blue" : "red";
      return startDrawingPhase(room, nextTeam);
    }

    broadcastRoom(room);
  });

  socket.on("end_guessing", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "guessing") return;
    const player = room.players.get(socket.id);
    if (!player || player.team !== room.turnTeam || player.role !== "guesser") return;

    const nextTeam = room.turnTeam === "red" ? "blue" : "red";
    startDrawingPhase(room, nextTeam);
  });

  socket.on("play_again", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;

    clearTurnTimer(room);
    const shuffled = shuffleArray(Array.from(room.players.values()));
    const half = Math.ceil(shuffled.length / 2);

    shuffled.forEach((p, idx) => {
      p.team = idx < half ? "red" : "blue";
      p.role = idx === 0 || idx === half ? "spymaster" : "guesser";
    });

    room.phase = "lobby";
    room.board = [];
    room.currentStrokes = [];
    room.winner = null;
    room.winReason = "";
    broadcastRoom(room);
  });

  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    room.players.delete(socket.id);

    if (room.players.size === 0) {
      clearTurnTimer(room);
      rooms.delete(code);
      return;
    }

    if (room.hostId === socket.id) {
      room.hostId = Array.from(room.players.keys())[0];
    }

    if (room.phase !== "lobby" && room.phase !== "gameover") {
      const players = Array.from(room.players.values());
      const valid =
        players.some((p) => p.team === "red" && p.role === "spymaster") &&
        players.some((p) => p.team === "red" && p.role === "guesser") &&
        players.some((p) => p.team === "blue" && p.role === "spymaster") &&
        players.some((p) => p.team === "blue" && p.role === "guesser");

      if (!valid) {
        clearTurnTimer(room);
        room.phase = "lobby";
        room.board = [];
        room.currentStrokes = [];
        io.to(code).emit("error_msg", "A key player left—returned to lobby.");
      }
    }

    broadcastRoom(room);
  });
});

const PORT = process.env.PORT || 3000;
const PUBLIC_URL = process.env.RENDER_EXTERNAL_URL || `0.0.0.0:${PORT}`;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`CIPHERINK server listening on ${PUBLIC_URL}`);
});