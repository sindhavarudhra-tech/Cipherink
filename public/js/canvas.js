class SketchPad {
  constructor(canvasEl, inkBarEl, inkLabelEl, options = {}) {
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext("2d");
    this.inkBarEl = inkBarEl;
    this.inkLabelEl = inkLabelEl;

    this.inkLimit = "1600";
    this.inkUsed = 0;
    this.strokes = [];
    this.activeStroke = null;
    this.isDrawing = false;
    this.canDraw = false;

    this.onStrokeComplete = options.onStrokeComplete || null;
    this.onClearCanvas = options.onClearCanvas || null;

    this.bindEvents();
    this.redraw();
  }

  setInkLimit(limit) {
    this.inkLimit = limit === "unlimited" ? "unlimited" : Number(limit) || 1600;
    this.updateInkUI();
  }

  isUnlimited() {
    return this.inkLimit === "unlimited";
  }

  setCanDraw(enabled) {
    this.canDraw = Boolean(enabled);
    this.canvas.style.pointerEvents = this.canDraw ? "auto" : "none";
    if (!this.canDraw) {
      this.isDrawing = false;
      this.activeStroke = null;
    }
  }

  reset(strokes = []) {
    this.strokes = Array.isArray(strokes)
      ? strokes.map((s) => ({
          ...s,
          points: Array.isArray(s.points) ? [...s.points] : []
        }))
      : [];
    this.activeStroke = null;
    this.isDrawing = false;
    this.inkUsed = this.computeTotalLength(this.strokes);
    this.updateInkUI();
    this.redraw();
  }

  appendRemoteStroke(stroke) {
    if (!stroke || !Array.isArray(stroke.points) || stroke.points.length === 0) return;
    this.strokes.push({
      ...stroke,
      points: [...stroke.points]
    });
    this.inkUsed = this.computeTotalLength(this.strokes);
    this.updateInkUI();
    this.redraw();
  }

  clear(emitRemote = false) {
    this.strokes = [];
    this.activeStroke = null;
    this.isDrawing = false;
    this.inkUsed = 0;
    this.updateInkUI();
    this.redraw();
    if (emitRemote && typeof this.onClearCanvas === "function") {
      this.onClearCanvas();
    }
  }

  computeTotalLength(strokes) {
    let total = 0;
    for (const stroke of strokes) {
      if (!stroke || !Array.isArray(stroke.points)) continue;
      for (let i = 1; i < stroke.points.length; i++) {
        const dx = stroke.points[i].x - stroke.points[i - 1].x;
        const dy = stroke.points[i].y - stroke.points[i - 1].y;
        total += Math.hypot(dx, dy);
      }
    }
    return total;
  }

  updateInkUI() {
    if (this.isUnlimited()) {
      if (this.inkBarEl) {
        this.inkBarEl.style.width = "100%";
        this.inkBarEl.style.background = "#1e5bb8";
      }
      if (this.inkLabelEl) {
        this.inkLabelEl.textContent = "∞";
      }
      return;
    }

    const remaining = Math.max(0, this.inkLimit - this.inkUsed);
    const pct = Math.round((remaining / this.inkLimit) * 100);
    if (this.inkBarEl) {
      this.inkBarEl.style.width = `${pct}%`;
      this.inkBarEl.style.background = pct < 20 ? "#c83228" : "#d98218";
    }
    if (this.inkLabelEl) {
      this.inkLabelEl.textContent = `${pct}%`;
    }
  }

  getPoint(e) {
    const rect = this.canvas.getBoundingClientRect();
    const scaleX = this.canvas.width / rect.width;
    const scaleY = this.canvas.height / rect.height;
    const clientX = e.touches && e.touches[0] ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches && e.touches[0] ? e.touches[0].clientY : e.clientY;
    return {
      x: (clientX - rect.left) * scaleX,
      y: (clientY - rect.top) * scaleY
    };
  }

  bindEvents() {
    const end = () => {
      if (this.isDrawing && this.activeStroke && this.activeStroke.points.length > 0) {
        const finishedStroke = {
          ...this.activeStroke,
          points: [...this.activeStroke.points]
        };
        if (typeof this.onStrokeComplete === "function") {
          this.onStrokeComplete(finishedStroke);
        }
      }
      this.isDrawing = false;
      this.activeStroke = null;
    };

    const start = (e) => {
      if (!this.canDraw) return;
      if (!this.isUnlimited() && this.inkUsed >= this.inkLimit) return;
      e.preventDefault();
      this.isDrawing = true;
      const pt = this.getPoint(e);
      this.activeStroke = {
        color: "#171717",
        width: 5,
        points: [pt]
      };
      this.strokes.push(this.activeStroke);
      this.redraw();
    };

    const move = (e) => {
      if (!this.canDraw || !this.isDrawing || !this.activeStroke) return;
      e.preventDefault();
      const pt = this.getPoint(e);
      const prev = this.activeStroke.points[this.activeStroke.points.length - 1];
      const segDist = Math.hypot(pt.x - prev.x, pt.y - prev.y);

      if (this.isUnlimited()) {
        this.activeStroke.points.push(pt);
        this.inkUsed += segDist;
        this.updateInkUI();
        this.redraw();
        return;
      }

      const remainingInk = this.inkLimit - this.inkUsed;
      if (remainingInk <= 0) {
        end();
        return;
      }

      if (segDist <= remainingInk) {
        this.activeStroke.points.push(pt);
        this.inkUsed += segDist;
      } else {
        const ratio = remainingInk / segDist;
        this.activeStroke.points.push({
          x: prev.x + (pt.x - prev.x) * ratio,
          y: prev.y + (pt.y - prev.y) * ratio
        });
        this.inkUsed = this.inkLimit;
        end();
      }

      this.updateInkUI();
      this.redraw();
    };

    this.canvas.addEventListener("mousedown", start);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", end);

    this.canvas.addEventListener("touchstart", start, { passive: false });
    window.addEventListener("touchmove", move, { passive: false });
    window.addEventListener("touchend", end);
  }

  redraw() {
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.lineCap = "round";
    this.ctx.lineJoin = "round";

    for (const stroke of this.strokes) {
      if (!stroke || !stroke.points || stroke.points.length === 0) continue;
      this.ctx.strokeStyle = stroke.color || "#171717";
      this.ctx.lineWidth = stroke.width || 5;
      this.ctx.fillStyle = stroke.color || "#171717";

      if (stroke.points.length === 1) {
        this.ctx.beginPath();
        this.ctx.arc(stroke.points[0].x, stroke.points[0].y, (stroke.width || 5) / 2, 0, Math.PI * 2);
        this.ctx.fill();
        continue;
      }

      this.ctx.beginPath();
      this.ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
      for (let i = 1; i < stroke.points.length; i++) {
        this.ctx.lineTo(stroke.points[i].x, stroke.points[i].y);
      }
      this.ctx.stroke();
    }
  }
}