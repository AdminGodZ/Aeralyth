"use client";

import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

export const MATRIX_ROWS = 8;

// How far the edge of the lit area frays, in columns.
const FRAY = 2.4;
const CELL_SHARE = 0.74;
const INTRO_MS = 1700;
const CHANGE_MS = 1100;
const WAVE_MS = 1900;
const WAVE_EVERY_MS = 7500;
const IDLE_FRAME_MS = 33;
const MAX_PIXELS = 170;
const RAMP_STEPS = 48;

type Rgb = readonly [number, number, number];

/** A loose pixel on its way into the bar, or blown off its edge. */
type LoosePixel = {
  arriving: boolean;
  born: number;
  life: number;
  fromX: number;
  fromY: number;
  bendX: number;
  bendY: number;
  toX: number;
  toY: number;
  size: number;
  shade: number;
};

/** How many of `cells` stand for `share` of the space, 0 to 1. */
export function countLitCells(share: number, cells: number) {
  if (!Number.isFinite(share) || share <= 0 || cells < 1) return 0;
  if (share >= 1) return cells;
  // A sliver of usage stays visible, and so does a sliver of free space.
  return Math.min(cells - 1, Math.max(1, Math.round(share * cells)));
}

/**
 * The order in which cells light up: left to right with a frayed edge.
 * Cells are numbered column by column; the result holds each cell's turn.
 */
export function rankCells(columns: number, rows: number) {
  const turns = new Float32Array(columns * rows);
  for (let cell = 0; cell < turns.length; cell += 1) {
    const column = Math.floor(cell / rows);
    turns[cell] = column + cellNoise(column, cell % rows, 3) * FRAY;
  }
  const order = Array.from(turns.keys()).sort(
    (left, right) => turns[left] - turns[right],
  );
  const ranks = new Uint32Array(turns.length);
  order.forEach((cell, rank) => {
    ranks[cell] = rank;
  });
  return ranks;
}

function cellNoise(column: number, row: number, channel: number) {
  let hash =
    Math.imul(column + 1, 374761393) ^
    Math.imul(row + 1, 668265263) ^
    Math.imul(channel + 1, 2246822519);
  hash = Math.imul(hash ^ (hash >>> 13), 1274126177);
  return ((hash ^ (hash >>> 16)) >>> 0) / 4294967296;
}

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}

function mix(from: Rgb, to: Rgb, amount: number): Rgb {
  return [
    from[0] + (to[0] - from[0]) * amount,
    from[1] + (to[1] - from[1]) * amount,
    from[2] + (to[2] - from[2]) * amount,
  ];
}

function rgba([red, green, blue]: Rgb, alpha: number) {
  return `rgba(${Math.round(red)}, ${Math.round(green)}, ${Math.round(blue)}, ${alpha})`;
}

/** Dark accent, accent, light accent, white. */
function buildRamp(accent: Rgb) {
  const stops: [number, Rgb][] = [
    [0, mix(accent, [0, 0, 0], 0.62)],
    [0.38, accent],
    [0.7, mix(accent, [255, 255, 255], 0.52)],
    [1, mix(accent, [255, 255, 255], 0.95)],
  ];
  return Array.from({ length: RAMP_STEPS }, (_, step) => {
    const level = step / (RAMP_STEPS - 1);
    const upper = Math.max(
      1,
      stops.findIndex(([at]) => at >= level),
    );
    const [from, low] = stops[upper - 1];
    const [to, high] = stops[upper];
    return rgba(mix(low, high, (level - from) / (to - from)), 1);
  });
}

function createMatrixController(canvas: HTMLCanvasElement, track: HTMLElement) {
  const context = canvas.getContext("2d");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const surface = track.parentElement ?? track;
  let share = 0;
  let scale = 1;
  let width = 0;
  let height = 0;
  // Where the grid sits inside the canvas, which also covers the space around.
  let left = 0;
  let top = 0;
  let pitch = 0;
  let columns = 0;
  let ranks = new Uint32Array(0);
  let noise = new Float32Array(0);
  let accent: Rgb = [255, 255, 255];
  let ramp: string[] = [];
  let changeFrom = 0;
  let changeAt = -1;
  let changeMs = INTRO_MS;
  let lit = 0;
  let waveAt = Number.POSITIVE_INFINITY;
  let loose: LoosePixel[] = [];
  let owed = 0;
  let pointer: { x: number; y: number } | null = null;
  let pointerX = 0;
  let pointerY = 0;
  let pointerGlow = 0;
  let visible = false;
  let frame = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastPaint = 0;
  let disposed = false;

  function resolvePalette() {
    // Drawing one pixel turns any CSS color into plain channels.
    const probe = document.createElement("canvas");
    probe.width = 1;
    probe.height = 1;
    const pen = probe.getContext("2d", { willReadFrequently: true });
    if (!pen) return;
    pen.fillStyle = getComputedStyle(canvas).color;
    pen.fillRect(0, 0, 1, 1);
    const [red, green, blue] = pen.getImageData(0, 0, 1, 1).data;
    accent = [red, green, blue];
    ramp = buildRamp(accent);
  }

  function layout() {
    const bounds = canvas.getBoundingClientRect();
    const grid = track.getBoundingClientRect();
    if (!bounds.width || !grid.width || !grid.height) return;
    scale = Math.min(window.devicePixelRatio || 1, 2);
    width = bounds.width;
    height = bounds.height;
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    left = grid.left - bounds.left;
    top = grid.top - bounds.top;
    const before = columns;
    columns = Math.round(grid.width / (grid.height / MATRIX_ROWS));
    // The last cell ends flush with the text above and below the bar.
    pitch = grid.width / (columns - 1 + CELL_SHARE);
    if (columns === before) return;
    ranks = rankCells(columns, MATRIX_ROWS);
    noise = new Float32Array(columns * MATRIX_ROWS * 3);
    for (let index = 0; index < noise.length; index += 1) {
      const cell = Math.floor(index / 3);
      const column = Math.floor(cell / MATRIX_ROWS);
      noise[index] = cellNoise(column, cell % MATRIX_ROWS, index % 3);
    }
    // A change in width redraws the same share without replaying the entrance.
    lit = before ? (lit / (before * MATRIX_ROWS)) * columns * MATRIX_ROWS : 0;
    changeFrom = lit;
  }

  function startChange(duration: number) {
    changeFrom = lit;
    changeAt = -1;
    changeMs = duration;
    waveAt = Number.POSITIVE_INFINITY;
  }

  function spawn(now: number, arriving: boolean) {
    if (loose.length >= MAX_PIXELS) return;
    const edge = left + (lit / MATRIX_ROWS) * pitch;
    const roomLeft = edge - left;
    const roomRight = width - edge;
    // Pixels use the side of the edge that has room for them.
    const side = Math.random() * pitch * 14 < roomLeft ? -1 : 1;
    const reach = Math.min(
      pitch * 30,
      Math.max(pitch * 5, side < 0 ? roomLeft : roomRight),
    );
    const distance = pitch + reach * Math.random() ** 2.3;
    const nearX = edge - Math.random() * pitch * 1.6;
    const nearY = top + Math.random() * MATRIX_ROWS * pitch;
    const farX = nearX + side * distance;
    const farY =
      nearY + (Math.random() - 0.56) * pitch * (3 + (distance / reach) * 11);
    const bend = (Math.random() - 0.5) * pitch * 9;
    loose.push({
      arriving,
      born: now,
      life: (arriving ? 520 : 1100) + Math.random() * (arriving ? 520 : 1300),
      fromX: arriving ? farX : nearX,
      fromY: arriving ? farY : nearY,
      bendX: (nearX + farX) / 2,
      bendY: (nearY + farY) / 2 + bend,
      toX: arriving ? nearX : farX,
      toY: arriving ? nearY : farY,
      size: pitch * (0.2 + Math.random() ** 1.6 * 0.5),
      shade: 0.55 + Math.random() * 0.45,
    });
  }

  function drawCell(x: number, y: number, size: number) {
    if (!context) return;
    const snappedX = Math.round(x * scale) / scale;
    const snappedY = Math.round(y * scale) / scale;
    const snappedSize = Math.max(1, Math.round(size * scale)) / scale;
    if (snappedSize < 5) {
      context.fillRect(snappedX, snappedY, snappedSize, snappedSize);
      return;
    }
    context.beginPath();
    context.roundRect(
      snappedX,
      snappedY,
      snappedSize,
      snappedSize,
      snappedSize * 0.16,
    );
    context.fill();
  }

  function drawGlow(x: number, y: number, radius: number, stops: string[]) {
    if (!context) return;
    const glow = context.createRadialGradient(x, y, 0, x, y, radius);
    stops.forEach((stop, index) => {
      glow.addColorStop(index / (stops.length - 1), stop);
    });
    context.fillStyle = glow;
    context.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }

  /** Paints one frame and returns whether the next one is due right away. */
  function paint(now: number) {
    if (!context || columns === 0) return false;
    const animated = !reducedMotion.matches;
    const elapsed = Math.min(100, now - lastPaint);
    const time = animated ? now / 1000 : 0;
    const cells = columns * MATRIX_ROWS;
    const target = countLitCells(share, cells);

    if (changeAt < 0 && visible) changeAt = now;
    const progress = animated
      ? changeAt < 0
        ? 0
        : clamp01((now - changeAt) / changeMs)
      : 1;
    const changing = progress < 1;
    lit = changeFrom + (target - changeFrom) * (1 - (1 - progress) ** 3);
    if (!changing && animated && waveAt === Number.POSITIVE_INFINITY)
      waveAt = now;
    if (now - waveAt > WAVE_EVERY_MS) waveAt = now;

    const edgeColumn = lit / MATRIX_ROWS;
    const edgeX = left + edgeColumn * pitch;
    const middleY = top + (MATRIX_ROWS * pitch) / 2;
    const waveAge = (now - waveAt) / WAVE_MS;
    const waving = animated && waveAge >= 0 && waveAge < 1;
    const waveColumn = edgeColumn + waveAge * (columns - edgeColumn + 10);
    const waveLevel = waving ? 0.85 * (1 - waveAge) ** 1.4 : 0;

    const pointerTarget = pointer && animated ? 1 : 0;
    pointerGlow +=
      (pointerTarget - pointerGlow) * (1 - Math.exp(-elapsed / 90));
    if (pointer) {
      pointerX = pointer.x;
      pointerY = pointer.y;
    }

    if (animated && lit > 0) {
      owed += (elapsed / 1000) * (changing ? 170 * (1 - progress) + 30 : 30);
      while (owed >= 1) {
        owed -= 1;
        spawn(now, changing || Math.random() < 0.4);
      }
    }

    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    context.globalAlpha = 1;

    const heat = changing ? 1 - 0.35 * progress : 0.65;
    const breath = heat * (1 + 0.1 * Math.sin(time * 1.7));
    if (lit > 0) {
      drawGlow(edgeX, middleY, pitch * 13, [
        rgba(accent, 0.62 * breath),
        rgba(accent, 0.3 * breath),
        rgba(accent, 0.11 * breath),
        rgba(accent, 0.03 * breath),
        rgba(accent, 0),
      ]);
    }

    const size = pitch * CELL_SHARE;
    // White heat reaches back from the edge, less far on a nearly empty bar.
    const heatReach = Math.min(6.5, 0.8 + edgeColumn * 0.3);
    const sheen = ((time * 0.16) % 1.5) * (columns + 20) - 10;
    for (let cell = 0; cell < cells; cell += 1) {
      const column = Math.floor(cell / MATRIX_ROWS);
      const row = cell % MATRIX_ROWS;
      const x = left + column * pitch;
      const y = top + row * pitch;
      const grain = noise[cell * 3];
      const near =
        pointerGlow > 0.01
          ? pointerGlow *
            Math.exp(
              -(
                ((x + size / 2 - pointerX) ** 2 +
                  (y + size / 2 - pointerY) ** 2) /
                (pitch * 3.4) ** 2
              ),
            )
          : 0;
      const filled = clamp01(lit - ranks[cell]);
      if (filled < 1) {
        const wave = waving
          ? waveLevel *
            Math.exp(-(((column + grain * 5 - 2.5 - waveColumn) / 3.2) ** 2))
          : 0;
        context.globalAlpha = (1 - filled) * (0.065 + 0.025 * grain);
        context.fillStyle = "#fff";
        drawCell(x, y, size);
        const tint = Math.min(0.9, wave * (0.35 + 0.65 * grain) + near * 0.55);
        if (tint > 0.01) {
          context.globalAlpha = (1 - filled) * tint;
          context.fillStyle = ramp[Math.round((RAMP_STEPS - 1) * 0.45)];
          drawCell(x, y, size);
        }
      }
      if (filled > 0) {
        const columnTone = cellNoise(column, 0, 5);
        const flicker = Math.sin(
          time * (0.7 + noise[cell * 3 + 1] * 1.6) +
            noise[cell * 3 + 2] * 6.2832,
        );
        const level =
          0.02 +
          0.28 * columnTone +
          0.34 * grain ** 1.5 +
          0.11 * flicker +
          0.26 * Math.exp(-(((column - sheen) / 4) ** 2)) +
          0.95 * heat * Math.exp(-(edgeColumn - column) / heatReach) +
          0.4 * near;
        context.globalAlpha = filled;
        context.fillStyle =
          ramp[Math.round(clamp01(level) * (RAMP_STEPS - 1))] ?? "#fff";
        drawCell(x, y, size);
      }
    }

    if (lit > 0) {
      context.globalCompositeOperation = "screen";
      context.globalAlpha = 1;
      drawGlow(edgeX, middleY, pitch * 4.6, [
        rgba(mix(accent, [255, 255, 255], 0.45), 0.7 * breath),
        rgba(accent, 0.3 * breath),
        rgba(accent, 0),
      ]);
      context.globalCompositeOperation = "source-over";
    }

    loose = loose.filter((pixel) => now - pixel.born < pixel.life);
    for (const pixel of loose) {
      const age = (now - pixel.born) / pixel.life;
      const step = pixel.arriving ? age ** 1.8 : 1 - (1 - age) ** 2;
      const rest = 1 - step;
      const x =
        rest * rest * pixel.fromX +
        2 * rest * step * pixel.bendX +
        step * step * pixel.toX;
      const y =
        rest * rest * pixel.fromY +
        2 * rest * step * pixel.bendY +
        step * step * pixel.toY;
      const presence = pixel.arriving
        ? Math.min(1, age * 3)
        : (1 - age) ** 1.3 * Math.min(1, age * 8);
      const brightness = pixel.shade * (pixel.arriving ? 0.45 + 0.55 * age : 1);
      context.globalAlpha = presence * brightness;
      context.fillStyle = ramp[Math.round((RAMP_STEPS - 1) * 0.92)] ?? "#fff";
      drawCell(
        x,
        y,
        pixel.size * (pixel.arriving ? 0.6 + 0.6 * age : 1 - 0.4 * age),
      );
    }
    context.globalAlpha = 1;
    return changing || waving || Math.abs(pointerTarget - pointerGlow) > 0.01;
  }

  function tick(now: number) {
    frame = 0;
    if (disposed) return;
    const urgent = paint(now);
    lastPaint = now;
    if (reducedMotion.matches || !visible || document.hidden) return;
    if (urgent) schedule();
    else {
      // At rest the bar only shimmers, so it sleeps between frames.
      idleTimer = setTimeout(schedule, IDLE_FRAME_MS);
    }
  }

  function schedule() {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    if (!frame && !disposed) frame = requestAnimationFrame(tick);
  }

  function onPointerMove(event: PointerEvent) {
    if (event.pointerType === "touch") return;
    const bounds = canvas.getBoundingClientRect();
    pointer = {
      x: event.clientX - bounds.left,
      y: event.clientY - bounds.top,
    };
    schedule();
  }

  function onPointerLeave() {
    pointer = null;
    schedule();
  }

  const resizeObserver = new ResizeObserver(() => {
    layout();
    // Resizing clears the bitmap, so repaint before the browser presents it.
    paint(performance.now());
    schedule();
  });
  resizeObserver.observe(canvas);

  const intersectionObserver = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible) schedule();
  });
  intersectionObserver.observe(track);

  // The accent color is a user preference applied to the root element.
  const paletteObserver = new MutationObserver(() => {
    resolvePalette();
    schedule();
  });
  paletteObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style"],
  });

  surface.addEventListener("pointermove", onPointerMove);
  surface.addEventListener("pointerleave", onPointerLeave);
  document.addEventListener("visibilitychange", schedule);
  reducedMotion.addEventListener("change", schedule);
  resolvePalette();

  return {
    update(next: number) {
      if (next === share) return;
      const entrance = share === 0;
      share = next;
      startChange(entrance ? INTRO_MS : CHANGE_MS);
      schedule();
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      clearTimeout(idleTimer);
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      paletteObserver.disconnect();
      surface.removeEventListener("pointermove", onPointerMove);
      surface.removeEventListener("pointerleave", onPointerLeave);
      document.removeEventListener("visibilitychange", schedule);
      reducedMotion.removeEventListener("change", schedule);
    },
  };
}

/**
 * A usage bar made of pixels that gather at its glowing edge. The canvas
 * reaches past the bar, so loose pixels can cross the card around it. It is
 * decorative: the figures must also be present as text next to it.
 */
export function StorageMatrix({
  share,
  className,
}: {
  /** The part of the space that is in use, 0 to 1. */
  share: number;
  className?: string;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const controllerRef = useRef<ReturnType<
    typeof createMatrixController
  > | null>(null);

  useEffect(() => {
    if (!canvasRef.current || !trackRef.current) return;
    const controller = createMatrixController(
      canvasRef.current,
      trackRef.current,
    );
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.update(share);
  }, [share]);

  return (
    <div
      ref={trackRef}
      className={cn("storage-matrix", className)}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="storage-matrix-canvas" />
    </div>
  );
}
