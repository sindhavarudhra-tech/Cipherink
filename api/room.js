const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand
} = require("@aws-sdk/lib-dynamodb");
const { drawFreshWords } = require("../data/words");

const TABLE_NAME = process.env.TABLE_NAME || "cipherink-db";
const ROOM_TTL_SECONDS = 60 * 60 * 6;

const ddbClient = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(ddbClient, {
  marshallOptions: { removeUndefinedValues: true }
});

const memoryRooms = new Map();

function roomPk(code) {
  return `ROOM#${code}`;
}

function makeSessionId() {
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

async function getRoom(code) {
  if (!code) return null;
  const cleanCode = code.trim().toUpperCase();
  try {
    const res = await ddb.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: { pk: roomPk(cleanCode), sk: "STATE" }
      })
    );
    return res.Item ? res.Item.room : null;
  } catch (err) {
    console.error("DynamoDB getRoom error:", err);
    return memoryRooms.get(cleanCode) || null;
  }
}

async function saveRoom(room) {
  if (!room || !room.code) return;
  const cleanCode = room.code.trim().toUpperCase();
  room.code = cleanCode;
  const ttl = Math.floor(Date.now() / 1000) + ROOM_TTL_SECONDS;

  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          pk: roomPk(cleanCode),
          sk: "STATE",
          room,
          ttl
        }
      })
    );
  } catch (err) {
    console.error("DynamoDB saveRoom error:", err);
  }
  memoryRooms.set(cleanCode, room);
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
    room.notice = `Time ran out! ${expiredTeam === "red" ? "CRIMSON" : "COBALT"}'s turn cancelled — ${nextTeam === "red" ? "CRIMSON" : "COBALT"} Spymaster is now drawing.`;
    room.noticeId = Date.now();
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
    notice: room.notice || null,
    noticeId: room.noticeId || 0,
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

async function processRoomAction(body) {
  const action = body.action;

  if (action === "create_room") {
    const cleanName = (body.nickname || "").trim().slice(0, 18);
    if (!cleanName) {
      return { error: "Enter a nickname first." };
    }

    const sessionId = makeSessionId();
    let code = generateRoomCode();
    while (await getRoom(code)) {
      code = generateRoomCode();
    }

    const room = {
      code,
      hostId: sessionId,
      phase: "lobby",
      settings: {
        drawTime: 45,
        inkLimit: "1600",
        startingTeam: "random"
      },
      players: [
        {
          id: sessionId,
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
      winReason: "",
      notice: null,
      noticeId: 0
    };

    await saveRoom(room);
    return {
      sessionId,
      code,
      room,
      state: sanitizeRoomForPlayer(room, sessionId)
    };
  }

  if (action === "join_room") {
    const cleanCode = (body.code || "").trim().toUpperCase();
    const cleanName = (body.nickname || "").trim().slice(0, 18);
    if (!cleanName) {
      return { error: "Enter a nickname first." };
    }

    const room = await getRoom(cleanCode);
    if (!room) {
      return { error: "Room not found or already closed." };
    }
    if (room.players.length >= 12) {
      return { error: "Room is full (max 12)." };
    }
    if (room.phase !== "lobby") {
      return { error: "Game already in progress." };
    }

    const sessionId = makeSessionId();
    const redCount = room.players.filter((p) => p.team === "red").length;
    const blueCount = room.players.filter((p) => p.team === "blue").length;
    const team = redCount <= blueCount ? "red" : "blue";

    room.players.push({
      id: sessionId,
      name: cleanName,
      team,
      role: "guesser"
    });

    await saveRoom(room);
    return {
      sessionId,
      code: cleanCode,
      room,
      state: sanitizeRoomForPlayer(room, sessionId)
    };
  }

  const sessionId = body.sessionId;
  const code = (body.code || "").trim().toUpperCase();
  const room = await getRoom(code);
  if (!room) {
    return { error: "Room not found or expired." };
  }

  const expired = checkAndApplyExpiredDrawTurn(room);
  const player = room.players.find((p) => p.id === sessionId);

  if (action === "sync") {
    if (expired) {
      await saveRoom(room);
    }
    return { room, state: sanitizeRoomForPlayer(room, sessionId) };
  }

  if (!player) {
    return { room, state: sanitizeRoomForPlayer(room, sessionId) };
  }

  if (action === "select_seat" && room.phase === "lobby") {
    if (body.role === "spymaster") {
      const existingSpy = room.players.find(
        (p) => p.team === body.team && p.role === "spymaster" && p.id !== sessionId
      );
      if (existingSpy) {
        return {
          error: "That team already has a Spymaster.",
          room,
          state: sanitizeRoomForPlayer(room, sessionId)
        };
      }
    }
    player.team = body.team;
    player.role = body.role;
    await saveRoom(room);
  } else if (action === "update_settings" && room.hostId === sessionId && room.phase === "lobby") {
    const validInkLimits = ["900", "1600", "2800", "unlimited"];
    const incomingInk = String(body.settings?.inkLimit ?? room.settings.inkLimit);
    room.settings = {
      drawTime: [30, 45, 60, 90].includes(Number(body.settings?.drawTime))
        ? Number(body.settings.drawTime)
        : room.settings.drawTime,
      inkLimit: validInkLimits.includes(incomingInk) ? incomingInk : room.settings.inkLimit,
      startingTeam: ["random", "red", "blue"].includes(body.settings?.startingTeam)
        ? body.settings.startingTeam
        : room.settings.startingTeam
    };
    await saveRoom(room);
  } else if (action === "start_game" && room.hostId === sessionId && room.phase === "lobby") {
    const redSpy = room.players.filter((p) => p.team === "red" && p.role === "spymaster");
    const redGuess = room.players.filter((p) => p.team === "red" && p.role === "guesser");
    const blueSpy = room.players.filter((p) => p.team === "blue" && p.role === "spymaster");
    const blueGuess = room.players.filter((p) => p.team === "blue" && p.role === "guesser");

    if (redSpy.length !== 1 || blueSpy.length !== 1 || redGuess.length < 1 || blueGuess.length < 1) {
      return {
        error: "Need 1 Spymaster and at least 1 Guesser on both Red and Blue teams.",
        room,
        state: sanitizeRoomForPlayer(room, sessionId)
      };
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
  } else if (action === "submit_clue" && !expired) {
    if (room.phase === "drawing" && player.team === room.turnTeam && player.role === "spymaster") {
      const parsedClue = Math.max(0, Math.min(9, Number(body.clueNumber) || 1));
      room.currentStrokes = Array.isArray(body.strokes) ? body.strokes : [];
      room.clueNumber = parsedClue;
      room.guessesRemaining = parsedClue === 0 ? 99 : parsedClue + 1;
      room.phase = "guessing";
      room.drawEndsAt = null;
      await saveRoom(room);
    }
  } else if (action === "guess_card") {
    if (room.phase === "guessing" && player.team === room.turnTeam && player.role === "guesser") {
      const card = room.board[body.index];
      if (card && !card.revealed) {
        card.revealed = true;
        if (card.type === "assassin") {
          room.phase = "gameover";
          room.winner = room.turnTeam === "red" ? "blue" : "red";
          room.winReason = `${room.turnTeam === "red" ? "CRIMSON" : "COBALT"} Team triggered the Assassin!`;
          room.currentStrokes = [];
          room.drawEndsAt = null;
        } else if (checkWinCondition(room)) {
          room.currentStrokes = [];
        } else if (card.type !== room.turnTeam) {
          beginDrawingTurn(room, room.turnTeam === "red" ? "blue" : "red");
        } else {
          room.guessesRemaining -= 1;
          if (room.guessesRemaining <= 0) {
            beginDrawingTurn(room, room.turnTeam === "red" ? "blue" : "red");
          }
        }
        await saveRoom(room);
      }
    }
  } else if (action === "end_guessing") {
    if (room.phase === "guessing" && player.team === room.turnTeam && player.role === "guesser") {
      beginDrawingTurn(room, room.turnTeam === "red" ? "blue" : "red");
      await saveRoom(room);
    }
  } else if (action === "play_again" && room.hostId === sessionId) {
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
  } else if (expired) {
    await saveRoom(room);
  }

  return { room, state: sanitizeRoomForPlayer(room, sessionId) };
}

// HTTP handler compatibility (local / POST)
module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method !== "POST") {
    res.statusCode = 405;
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  let body = req.body;
  if (!body || typeof body === "string") {
    try {
      const raw = await new Promise((resolve, reject) => {
        let data = "";
        req.on("data", (chunk) => (data += chunk));
        req.on("end", () => resolve(data));
        req.on("error", reject);
      });
      body = raw ? JSON.parse(raw) : {};
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "Invalid JSON" }));
      return;
    }
  }

  const result = await processRoomAction(body);
  const { room, ...payload } = result;
  res.end(JSON.stringify(payload));
};

module.exports.getRoom = getRoom;
module.exports.saveRoom = saveRoom;
module.exports.sanitizeRoomForPlayer = sanitizeRoomForPlayer;
module.exports.processRoomAction = processRoomAction;
module.exports.ddb = ddb;
module.exports.TABLE_NAME = TABLE_NAME;