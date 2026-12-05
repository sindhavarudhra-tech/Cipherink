const views = {
  home: document.getElementById("view-home"),
  lobby: document.getElementById("view-lobby"),
  game: document.getElementById("view-game"),
  gameover: document.getElementById("view-gameover")
};

const toastEl = document.getElementById("toast");
let toastTimeout = null;
let currentState = null;
let countdownTimer = null;
let pollTimer = null;
let lastNoticeId = 0;

let sessionId = sessionStorage.getItem("cipherink_session_id") || null;
let activeRoomCode = sessionStorage.getItem("cipherink_room_code") || null;

const sketchPad = new SketchPad(
  document.getElementById("sketch-canvas"),
  document.getElementById("ink-bar"),
  document.getElementById("ink-percent")
);

function showToast(msg) {
  if (!msg) return;
  toastEl.textContent = msg;
  toastEl.classList.remove("hidden");
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => toastEl.classList.add("hidden"), 3000);
}

function applyServerState(state) {
  if (!state) return;
  currentState = state;
  activeRoomCode = state.code;
  sessionStorage.setItem("cipherink_room_code", activeRoomCode);

  if (state.noticeId && state.noticeId !== lastNoticeId && state.notice) {
    lastNoticeId = state.noticeId;
    showToast(state.notice);
  }

  if (state.phase === "lobby") {
    stopCountdown();
    switchView("lobby");
    renderLobby(state);
  } else if (state.phase === "drawing" || state.phase === "guessing") {
    switchView("game");
    renderGame(state);
    syncCountdown(state);
  } else if (state.phase === "gameover") {
    stopCountdown();
    switchView("gameover");
    renderGameOver(state);
  }
}

async function sendAction(action, payload = {}) {
  try {
    const res = await fetch("/api/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action,
        sessionId,
        code: activeRoomCode,
        ...payload
      })
    });
    const data = await res.json();
    if (data.sessionId) {
      sessionId = data.sessionId;
      sessionStorage.setItem("cipherink_session_id", sessionId);
    }
    if (data.error) {
      showToast(data.error);
    }
    if (data.state) {
      applyServerState(data.state);
      startPolling();
    }
  } catch {
    showToast("Network hiccup—retrying...");
  }
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    if (!activeRoomCode) return;
    try {
      const res = await fetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sync",
          sessionId,
          code: activeRoomCode
        })
      });
      const data = await res.json();
      if (data.state) {
        applyServerState(data.state);
      }
    } catch {
      // Ignore transient poll errors
    }
  }, 700);
}

function setTurnBackground(state) {
  document.body.classList.remove("turn-red", "turn-blue");
  if (state && (state.phase === "drawing" || state.phase === "guessing")) {
    document.body.classList.add(state.turnTeam === "red" ? "turn-red" : "turn-blue");
  }
}

function switchView(name) {
  Object.entries(views).forEach(([key, el]) => {
    el.classList.toggle("active", key === name);
  });
  if (name !== "game") {
    document.body.classList.remove("turn-red", "turn-blue");
  }
}

function stopCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function syncCountdown(state) {
  stopCountdown();
  const timerEl = document.getElementById("draw-timer");
  if (!timerEl) return;

  if (!state || state.phase !== "drawing") {
    timerEl.textContent = "--";
    return;
  }

  let secs = Number(state.timeLeft) || 0;
  timerEl.textContent = `${secs}s`;

  countdownTimer = setInterval(() => {
    secs = Math.max(0, secs - 1);
    timerEl.textContent = `${secs}s`;
    if (secs <= 0) {
      stopCountdown();
      sendAction("sync");
    }
  }, 1000);
}

if (activeRoomCode && sessionId) {
  startPolling();
  sendAction("sync");
}

const urlParams = new URLSearchParams(window.location.search);
const presetRoom = urlParams.get("room");
if (presetRoom) {
  document.getElementById("room-code-input").value = presetRoom.toUpperCase();
}

// HOME ACTIONS
document.getElementById("btn-create-room").addEventListener("click", () => {
  const nickname = document.getElementById("nickname-input").value;
  sendAction("create_room", { nickname });
});

document.getElementById("btn-join-room").addEventListener("click", () => {
  const nickname = document.getElementById("nickname-input").value;
  const code = document.getElementById("room-code-input").value;
  sendAction("join_room", { code, nickname });
});

// LOBBY ACTIONS
document.getElementById("btn-copy-invite").addEventListener("click", () => {
  if (!currentState) return;
  const inviteUrl = `${window.location.origin}/?room=${currentState.code}`;
  navigator.clipboard?.writeText(inviteUrl);
  showToast(`Copied invite link for room ${currentState.code}`);
});

document.getElementById("btn-join-red-guesser").addEventListener("click", () => {
  sendAction("select_seat", { team: "red", role: "guesser" });
});
document.getElementById("btn-join-red-spy").addEventListener("click", () => {
  sendAction("select_seat", { team: "red", role: "spymaster" });
});
document.getElementById("btn-join-blue-guesser").addEventListener("click", () => {
  sendAction("select_seat", { team: "blue", role: "guesser" });
});
document.getElementById("btn-join-blue-spy").addEventListener("click", () => {
  sendAction("select_seat", { team: "blue", role: "spymaster" });
});

["setting-draw-time", "setting-ink-limit", "setting-starting-team"].forEach((id) => {
  document.getElementById(id).addEventListener("change", () => {
    sendAction("update_settings", {
      settings: {
        drawTime: document.getElementById("setting-draw-time").value,
        inkLimit: document.getElementById("setting-ink-limit").value,
        startingTeam: document.getElementById("setting-starting-team").value
      }
    });
  });
});

document.getElementById("btn-start-game").addEventListener("click", () => {
  sendAction("start_game");
});

// GAME ACTIONS
document.getElementById("btn-clear-canvas").addEventListener("click", () => {
  sketchPad.clear();
});

document.getElementById("btn-submit-clue").addEventListener("click", () => {
  const clueNumber = document.getElementById("clue-number-select").value;
  sendAction("submit_clue", {
    clueNumber,
    strokes: sketchPad.strokes
  });
});

document.getElementById("btn-pass-guesses").addEventListener("click", () => {
  sendAction("end_guessing");
});

document.getElementById("btn-play-again").addEventListener("click", () => {
  sendAction("play_again");
});

// RENDERERS
function renderLobby(state) {
  document.getElementById("lobby-room-code").textContent = state.code;
  document.getElementById("lobby-player-count").textContent = state.players.length;

  const redList = document.getElementById("red-players");
  const blueList = document.getElementById("blue-players");
  redList.innerHTML = "";
  blueList.innerHTML = "";

  state.players.forEach((p) => {
    const li = document.createElement("li");
    li.className = "roster-item";
    const nameSpan = document.createElement("span");
    const tags = [];
    if (p.id === state.hostId) tags.push("Host");
    if (p.id === sessionId) tags.push("You");
    nameSpan.textContent = p.name + (tags.length ? ` (${tags.join(" · ")})` : "");

    const roleSpan = document.createElement("span");
    roleSpan.className = `role-tag ${p.role === "spymaster" ? "spy" : ""}`;
    roleSpan.textContent = p.role === "spymaster" ? "SPYMASTER" : "GUESSER";

    li.appendChild(nameSpan);
    li.appendChild(roleSpan);

    if (p.team === "red") redList.appendChild(li);
    else blueList.appendChild(li);
  });

  const isHost = Boolean(sessionId && sessionId === state.hostId);
  const drawSelect = document.getElementById("setting-draw-time");
  const inkSelect = document.getElementById("setting-ink-limit");
  const teamSelect = document.getElementById("setting-starting-team");

  const targetDraw = String(state.settings.drawTime);
  drawSelect.value = Array.from(drawSelect.options).some((o) => o.value === targetDraw)
    ? targetDraw
    : "45";

  const targetInk = String(state.settings.inkLimit);
  inkSelect.value = Array.from(inkSelect.options).some((o) => o.value === targetInk)
    ? targetInk
    : "1600";

  const targetTeam = String(state.settings.startingTeam);
  teamSelect.value = Array.from(teamSelect.options).some((o) => o.value === targetTeam)
    ? targetTeam
    : "random";

  drawSelect.disabled = !isHost;
  inkSelect.disabled = !isHost;
  teamSelect.disabled = !isHost;

  const redSpy = state.players.filter((p) => p.team === "red" && p.role === "spymaster").length;
  const redGuess = state.players.filter((p) => p.team === "red" && p.role === "guesser").length;
  const blueSpy = state.players.filter((p) => p.team === "blue" && p.role === "spymaster").length;
  const blueGuess = state.players.filter((p) => p.team === "blue" && p.role === "guesser").length;
  const validLineup = redSpy === 1 && blueSpy === 1 && redGuess >= 1 && blueGuess >= 1;

  const startBtn = document.getElementById("btn-start-game");
  startBtn.disabled = !(isHost && validLineup);
  startBtn.textContent = isHost
    ? validLineup
      ? "START MATCH"
      : "NEED 1 SPY + 1 GUESSER / TEAM"
    : "WAITING FOR HOST";
}

function renderGame(state) {
  setTurnBackground(state);

  const me = state.players.find((p) => p.id === state.hostId);
  const isMyTeamTurn = me && me.team === state.turnTeam;
  const isActiveSpymaster = isMyTeamTurn && me.role === "spymaster" && state.phase === "drawing";
  const isActiveGuesser = isMyTeamTurn && me.role === "guesser" && state.phase === "guessing";

  document.getElementById("score-red").textContent = state.scores.red;
  document.getElementById("score-blue").textContent = state.scores.blue;

  const teamName = state.turnTeam === "red" ? "CRIMSON" : "COBALT";
  const activeSpy = state.players.find(
    (p) => p.team === state.turnTeam && p.role === "spymaster"
  );
  const activeGuessers = state.players
    .filter((p) => p.team === state.turnTeam && p.role === "guesser")
    .map((p) => p.name);

  const banner = document.getElementById("turn-banner");
  const passBtn = document.getElementById("btn-pass-guesses");
  banner.className = `turn-banner ${state.turnTeam}-turn`;

  if (state.phase === "drawing") {
    const spyLabel = isActiveSpymaster
      ? "YOUR TURN TO DRAW"
      : `${activeSpy ? activeSpy.name : teamName + " Spymaster"} IS DRAWING`;
    document.getElementById("turn-team-label").textContent = `${teamName} TURN · ${spyLabel}`;
    document.getElementById("turn-phase-label").textContent =
      "Canvas reveals once Spymaster locks in clue";
    passBtn.classList.add("hidden");
  } else {
    const guesserLabel = isActiveGuesser
      ? "YOUR TURN TO GUESS"
      : `${activeGuessers.join(", ") || teamName + " Guessers"} GUESSING`;
    document.getElementById("turn-team-label").textContent = `${teamName} TURN · ${guesserLabel}`;
    document.getElementById("turn-phase-label").textContent =
      `Clue: ${state.clueNumber} · ${state.guessesRemaining} guess(es) remaining`;
    passBtn.classList.toggle("hidden", !isActiveGuesser);
  }

  sketchPad.setInkLimit(state.settings.inkLimit);

  const redBox = document.querySelector(".roster-red");
  const blueBox = document.querySelector(".roster-blue");
  redBox.classList.toggle("active-roster", state.turnTeam === "red");
  blueBox.classList.toggle("active-roster", state.turnTeam === "blue");

  const redGameList = document.getElementById("game-red-players");
  const blueGameList = document.getElementById("game-blue-players");
  redGameList.innerHTML = "";
  blueGameList.innerHTML = "";

  state.players.forEach((p) => {
    const chip = document.createElement("li");
    chip.className = "mini-player-chip";
    chip.textContent = p.name + (p.id === sessionId ? " (You)" : "");

    if (p.role === "spymaster") {
      const badge = document.createElement("span");
      badge.className = "spy-badge";
      badge.textContent = "SPY";
      chip.appendChild(badge);
    }

    if (p.team === "red") redGameList.appendChild(chip);
    else blueGameList.appendChild(chip);
  });

  const overlay = document.getElementById("canvas-overlay");
  const overlayText = document.getElementById("overlay-text");
  const spyControls = document.getElementById("spymaster-controls");

  if (state.phase === "drawing") {
    if (isActiveSpymaster) {
      overlay.classList.add("hidden");
      spyControls.classList.remove("hidden");
      sketchPad.setCanDraw(true);
      if (sketchPad.strokes.length === 0 && state.strokes.length > 0) {
        sketchPad.reset(state.strokes);
      }
    } else {
      overlay.classList.remove("hidden");
      overlayText.textContent = `${teamName} SPYMASTER IS DRAWING...`;
      spyControls.classList.add("hidden");
      sketchPad.setCanDraw(false);
      sketchPad.clear();
    }
  } else {
    overlay.classList.add("hidden");
    spyControls.classList.add("hidden");
    sketchPad.setCanDraw(false);
    sketchPad.reset(state.strokes);
  }

  const grid = document.getElementById("word-grid");
  grid.innerHTML = "";
  const isSpymasterView = me && me.role === "spymaster";

  state.board.forEach((card) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "word-card";
    btn.textContent = card.word;

    if (card.revealed) {
      btn.classList.add("revealed", `type-${card.type}`);
      btn.disabled = true;
    } else if (isSpymasterView && card.type !== "hidden") {
      btn.classList.add(`spy-${card.type}`);
      btn.disabled = !isActiveGuesser;
    } else {
      btn.disabled = !isActiveGuesser;
    }

    btn.addEventListener("click", () => {
      if (!isActiveGuesser || card.revealed) return;
      sendAction("guess_card", { index: card.index });
    });

    grid.appendChild(btn);
  });
}

function renderGameOver(state) {
  setTurnBackground(state);
  document.getElementById("winner-title").textContent =
    `${state.winner === "red" ? "CRIMSON" : "COBALT"} WINS`;
  document.getElementById("winner-reason").textContent = state.winReason;

  const finalGrid = document.getElementById("final-grid");
  finalGrid.innerHTML = "";
  state.board.forEach((card) => {
    const div = document.createElement("div");
    div.className = `word-card revealed type-${card.type}`;
    div.textContent = card.word;
    finalGrid.appendChild(div);
  });

  const isHost = sessionId === state.hostId;
  document.getElementById("btn-play-again").classList.toggle("hidden", !isHost);
  document.getElementById("waiting-rematch-msg").classList.toggle("hidden", isHost);
}