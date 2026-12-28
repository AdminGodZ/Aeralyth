import {
  aeralythLogoFacets,
  aeralythLogoToneLevels,
} from "@/components/aeralyth-logo";

// Brightness to color: black, blood red, red-orange, hot orange, pale coral,
// and a near-white only the ignition and the sparks reach.
const EMBER_STOPS = [
  [0, 0, 0, 0],
  [0.14, 58, 3, 2],
  [0.34, 158, 12, 3],
  [0.56, 238, 38, 6],
  [0.76, 255, 84, 20],
  [0.92, 255, 168, 112],
  [1, 255, 236, 214],
] as const;

// Pixels rush into the mark, then the wall ignites from there.
const GATHER_MS = 520;
const BLAST_MS = 1900;
const OPENING_MS = GATHER_MS + BLAST_MS + 900;
const PULSE_EVERY_MS = 8200;
const BUSY_PULSE_EVERY_MS = 900;
const REST_FRAME_MS = 33;
// The slow drifts of light are worked out this often, the fire every frame.
const DRIFT_EVERY_MS = 66;
const BURN_STEP_MS = 33;
const MAX_SPARKS = 260;
// Values precomputed per cell; see layout().
const FIELD_SIZE = 12;
// The band of light climbs from the lower left to the upper right.
const BAND_ANGLE = 0.44;

type Shock = {
  x: number;
  y: number;
  born: number;
  /** How long the front takes to cover `reach`, in milliseconds. */
  life: number;
  reach: number;
  strength: number;
  width: number;
};

/** A pixel that left the grid. Positions are CSS pixels, speeds per second. */
type Spark = {
  x: number;
  y: number;
  speedX: number;
  speedY: number;
  born: number;
  life: number;
  size: number;
  heat: number;
  /** Gathering sparks fall into the mark; the others drift up and cool. */
  gathers: boolean;
};

function buildEmberRamp() {
  const ramp = new Uint8ClampedArray(256 * 3);
  for (let level = 0; level < 256; level += 1) {
    const value = level / 255;
    let upper = 1;
    while (upper < EMBER_STOPS.length - 1 && EMBER_STOPS[upper][0] < value)
      upper += 1;
    const from = EMBER_STOPS[upper - 1];
    const to = EMBER_STOPS[upper];
    const mix = (value - from[0]) / (to[0] - from[0]);
    for (let channel = 0; channel < 3; channel += 1) {
      ramp[level * 3 + channel] =
        from[channel + 1] + (to[channel + 1] - from[channel + 1]) * mix;
    }
  }
  return ramp;
}

function latticeValue(x: number, y: number) {
  let hash = Math.imul(x, 374761393) ^ Math.imul(y, 668265263);
  hash = Math.imul(hash ^ (hash >>> 13), 1274126177);
  return ((hash ^ (hash >>> 16)) >>> 0) / 4294967296;
}

/** Smooth value noise in 0..1. */
function noise(x: number, y: number) {
  const cellX = Math.floor(x);
  const cellY = Math.floor(y);
  const fx = x - cellX;
  const fy = y - cellY;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const topLeft = latticeValue(cellX, cellY);
  const bottomLeft = latticeValue(cellX, cellY + 1);
  const top = topLeft + (latticeValue(cellX + 1, cellY) - topLeft) * ux;
  const bottom =
    bottomLeft + (latticeValue(cellX + 1, cellY + 1) - bottomLeft) * ux;
  return top + (bottom - top) * uy;
}

function smoothstep(from: number, to: number, value: number) {
  const amount = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return amount * amount * (3 - 2 * amount);
}

/** Draws the mark at one pixel per cell and returns each cell's brightness. */
function stencilMark(
  columns: number,
  rows: number,
  scale: number,
  centerX: number,
  centerY: number,
) {
  const lit = new Float32Array(columns * rows);
  const stencil = document.createElement("canvas");
  stencil.width = columns;
  stencil.height = rows;
  const pen = stencil.getContext("2d", { willReadFrequently: true });
  if (!pen) return lit;
  pen.setTransform(
    scale,
    0,
    0,
    scale,
    centerX - 32 * scale,
    centerY - 32 * scale,
  );
  for (const facet of aeralythLogoFacets) {
    const [first, ...rest] = facet.points;
    pen.beginPath();
    pen.moveTo(first[0], first[1]);
    for (const [x, y] of rest) pen.lineTo(x, y);
    pen.closePath();
    const from = aeralythLogoToneLevels[facet.from];
    const to = aeralythLogoToneLevels[facet.to];
    // Facets shade from their apex toward the middle of the far edge.
    const farX = rest.reduce((sum, point) => sum + point[0], 0) / rest.length;
    const farY = rest.reduce((sum, point) => sum + point[1], 0) / rest.length;
    const shade = pen.createLinearGradient(first[0], first[1], farX, farY);
    shade.addColorStop(0, `rgb(${from} ${from} ${from})`);
    shade.addColorStop(1, `rgb(${to} ${to} ${to})`);
    pen.fillStyle = shade;
    pen.fill();
  }
  const pixels = pen.getImageData(0, 0, columns, rows).data;
  for (let index = 0; index < lit.length; index += 1) {
    lit[index] = (pixels[index * 4] / 255) * (pixels[index * 4 + 3] / 255);
  }
  return lit;
}

/** A blurred copy of the mark: the glow that spills onto its neighbours. */
function blur(source: Float32Array, columns: number, rows: number) {
  const glow = new Float32Array(source.length);
  const reach = 3;
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      let sum = 0;
      let weight = 0;
      for (let dy = -reach; dy <= reach; dy += 1) {
        for (let dx = -reach; dx <= reach; dx += 1) {
          const x = column + dx;
          const y = row + dy;
          if (x < 0 || y < 0 || x >= columns || y >= rows) continue;
          const falloff = Math.exp(-(dx * dx + dy * dy) / 5);
          sum += source[y * columns + x] * falloff;
          weight += falloff;
        }
      }
      glow[row * columns + column] = sum / weight;
    }
  }
  return glow;
}

/**
 * Lets the fire climb one row. Every cell takes the heat of a cell below it, a
 * little cooler and a little to the side, which is what makes tongues of flame.
 */
export function burn(
  heat: Float32Array,
  columns: number,
  rows: number,
  random: () => number = Math.random,
) {
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const index = row * columns + column;
      const own = heat[index];
      let below = 0;
      if (row < rows - 1) {
        const side = Math.min(
          columns - 1,
          Math.max(0, column + Math.floor(random() * 3) - 1),
        );
        below = heat[(row + 1) * columns + side];
      }
      if (own === 0 && below === 0) continue;
      const risen = below * 0.965 - random() * 0.062;
      const left = Math.max(risen, own * 0.8 - 0.012);
      heat[index] = left > 0.004 ? left : 0;
    }
  }
}

/** How far a shock front has come, 0 to 1: fast at first, then slowing down. */
function shockProgress(age: number) {
  return 1 - (1 - Math.min(1, Math.max(0, age))) ** 2.1;
}

export function createLedMatrix(
  root: HTMLElement,
  canvases: {
    bloom: HTMLCanvasElement;
    cells: HTMLCanvasElement;
    cores: HTMLCanvasElement;
    sparks: HTMLCanvasElement;
  },
) {
  const layers = [canvases.bloom, canvases.cells, canvases.cores];
  const contexts = layers.map((canvas) => canvas.getContext("2d"));
  const sparkPen = canvases.sparks.getContext("2d");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const ramp = buildEmberRamp();
  const page = root.parentElement ?? root;
  let width = 0;
  let height = 0;
  let pitch = 10;
  let columns = 0;
  let rows = 0;
  let centerX = 0;
  let centerY = 0;
  let markSize = 0;
  let images: ImageData[] = [];
  // Per cell: band coordinates (along, across), band envelope, mark
  // brightness, corona strength, direction from the mark (x, y), distance from
  // it, the dimming over the page's text, the mark's soft glow, a fixed random
  // value and how ragged a shock front is there.
  let field = new Float32Array(0);
  let heat = new Float32Array(0);
  // The slowly drifting light behind the fire, one brightness per cell.
  let drifts = new Float32Array(0);
  let driftedAt = Number.NEGATIVE_INFINITY;
  let burnedAt = 0;
  let shocks: Shock[] = [];
  let sparks: Spark[] = [];
  let owedEmbers = 0;
  let opened = -1;
  let blasted = false;
  let pulsedAt = 0;
  let busy = false;
  let busyLevel = 0;
  let pointerX = 0;
  let pointerY = 0;
  let pointerMovedAt = Number.NEGATIVE_INFINITY;
  let pointerTravel = 0;
  let livelyUntil = 0;
  let paintedAt = 0;
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function layout() {
    width = root.clientWidth;
    height = root.clientHeight;
    if (width === 0 || height === 0) return;
    pitch = Math.min(14, Math.max(9, Math.round(width / 150)));
    columns = Math.ceil(width / pitch);
    rows = Math.ceil(height / pitch);
    root.style.setProperty("--led-pitch", `${pitch}px`);
    for (const canvas of layers) {
      canvas.width = columns;
      canvas.height = rows;
      canvas.style.width = `${columns * pitch}px`;
      canvas.style.height = `${rows * pitch}px`;
    }
    canvases.sparks.width = width;
    canvases.sparks.height = height;
    images = contexts.map(
      (context) =>
        context?.createImageData(columns, rows) ?? new ImageData(1, 1),
    );

    // The mark glows where the page reserves room for it; without that room
    // it sits small at the top, clear of the sign-in card.
    const bounds = root.getBoundingClientRect();
    const anchor = document
      .querySelector("[data-led-anchor]")
      ?.getBoundingClientRect();
    const anchored = anchor !== undefined && anchor.width > 0;
    markSize = anchored
      ? Math.min(anchor.width, anchor.height)
      : Math.min(height * 0.17, width * 0.36);
    centerX = anchored
      ? anchor.left - bounds.left + anchor.width / 2
      : width / 2;
    centerY = anchored
      ? anchor.top - bounds.top + anchor.height / 2
      : Math.max(markSize * 0.62, height * 0.1);

    const mark = stencilMark(
      columns,
      rows,
      markSize / pitch / 64,
      centerX / pitch,
      centerY / pitch,
    );
    const glow = blur(mark, columns, rows);
    field = new Float32Array(columns * rows * FIELD_SIZE);
    heat = new Float32Array(columns * rows);
    drifts = new Float32Array(columns * rows);
    driftedAt = Number.NEGATIVE_INFINITY;
    const cos = Math.cos(BAND_ANGLE);
    const sin = Math.sin(BAND_ANGLE);
    const reach = markSize / height;
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        const index = row * columns + column;
        const cell = index * FIELD_SIZE;
        const x = ((column + 0.5) * pitch - centerX) / height;
        const y = ((row + 0.5) * pitch - centerY) / height;
        const along = x * cos - y * sin;
        const across = x * sin + y * cos;
        const radius = Math.hypot(x, y);
        field[cell] = along;
        field[cell + 1] = across;
        // The mark sits in a darker pocket so its edges read against the light.
        const pocket = 1 - 0.88 * Math.exp(-((radius / (reach * 0.72)) ** 2));
        field[cell + 2] =
          (Math.exp(-((across / 0.18) ** 2)) *
            (0.5 + 0.5 * Math.exp(-((along / 1.5) ** 2))) +
            // A fainter second arm above the main band.
            0.32 *
              Math.exp(-(((across + 0.4) / 0.08) ** 2)) *
              Math.exp(-(((along - 0.35) / 0.8) ** 2))) *
          pocket;
        field[cell + 3] = mark[index] > 0.05 ? 0.74 + 0.26 * mark[index] : 0;
        // A corona of rays, strongest just outside the mark.
        field[cell + 4] = Math.exp(
          -(((radius - reach * 0.78) / (reach * 0.42)) ** 2),
        );
        field[cell + 5] = radius > 0 ? x / radius : 0;
        field[cell + 6] = radius > 0 ? y / radius : 0;
        field[cell + 7] = radius;
        // The page's text sits under the mark, so the light thins out there.
        const beside = anchored
          ? Math.max(
              anchor.left - bounds.left - (column + 0.5) * pitch,
              (column + 0.5) * pitch - (anchor.right - bounds.left),
            )
          : 0;
        field[cell + 8] = anchored
          ? 1 -
            0.78 *
              smoothstep(reach * 0.45, reach * 0.8, y) *
              (1 - smoothstep(0, 90, beside))
          : 1;
        field[cell + 9] = glow[index];
        field[cell + 10] = latticeValue(index, 7);
        // Fronts run ahead in some places and lag behind in others.
        field[cell + 11] =
          (noise(column * 0.16 + 40, row * 0.16 + 40) - 0.5) * 0.16 +
          (field[cell + 10] - 0.5) * 0.055;
      }
    }
  }

  function shock(
    x: number,
    y: number,
    now: number,
    shape: Pick<Shock, "life" | "reach" | "strength" | "width">,
  ) {
    shocks.push({ x, y, born: now, ...shape });
    if (shocks.length > 6) shocks.shift();
  }

  function addSpark(spark: Spark) {
    if (sparks.length >= MAX_SPARKS) sparks.shift();
    sparks.push(spark);
  }

  /** Pixels thrown out of a point in every direction. */
  function scatter(
    x: number,
    y: number,
    now: number,
    count: number,
    speed: number,
  ) {
    for (let index = 0; index < count; index += 1) {
      const angle = Math.random() * Math.PI * 2;
      const push = speed * (0.25 + Math.random() ** 1.6);
      addSpark({
        x,
        y,
        speedX: Math.cos(angle) * push,
        speedY: Math.sin(angle) * push - speed * 0.12,
        born: now,
        life: 700 + Math.random() * 1700,
        size: 2 + Math.random() ** 2 * pitch * 0.6,
        heat: 0.72 + Math.random() * 0.28,
        gathers: false,
      });
    }
  }

  /** Pixels that fall into the mark, all arriving at the same moment. */
  function gather(now: number, count: number, life: number) {
    for (let index = 0; index < count; index += 1) {
      const angle = Math.random() * Math.PI * 2;
      const distance = markSize * (0.7 + Math.random() * 1.5);
      const x = centerX + Math.cos(angle) * distance;
      const y = centerY + markSize * 0.1 + Math.sin(angle) * distance;
      addSpark({
        x,
        y,
        speedX: centerX - x,
        speedY: centerY + markSize * 0.1 - y,
        born: now,
        life: life * (0.75 + Math.random() * 0.25),
        size: 2 + Math.random() ** 2 * pitch * 0.45,
        heat: 0.6 + Math.random() * 0.4,
        gathers: true,
      });
    }
  }

  function driftLight(time: number) {
    for (let index = 0; index < drifts.length; index += 1) {
      const cell = index * FIELD_SIZE;
      const along = field[cell];
      const across = field[cell + 1];
      const strands = noise(along * 1.4 + time * 0.05, across * 12 + 3.7);
      const drift = noise(along * 0.55 - time * 0.02, across * 2.4 + 11.3);
      const band =
        field[cell + 2] *
        (0.07 + 1.55 * strands ** 2.3 * (0.35 + 0.65 * drift));
      const corona = field[cell + 4];
      // Sampling around a circle keeps the rays seamless all the way round.
      const rays =
        corona > 0.02
          ? corona *
            noise(
              field[cell + 5] * 2.6 + 20 + time * 0.045,
              field[cell + 6] * 2.6 + 20 - time * 0.03,
            ) **
              1.8
          : 0;
      const phase = field[cell + 10];
      const twinkle =
        1 + 0.22 * Math.sin(time * (0.5 + phase * 1.9) + phase * 40);
      drifts[index] =
        (1 - (1 - Math.min(0.7, band)) * (1 - rays * 0.7)) * twinkle +
        0.02 +
        0.04 * drift;
    }
  }

  /** Keeps the mark alight and lets the pointer leave a burning trail. */
  function feedFire(time: number, now: number, ignited: number) {
    // A small mark gets a small fire, or it would vanish in it.
    const size = Math.min(1, Math.max(0.42, markSize / pitch / 26));
    const fuel = (0.74 + 0.3 * busyLevel) * ignited * size;
    for (let index = 0; index < heat.length; index += 1) {
      if (field[index * FIELD_SIZE + 3] === 0) continue;
      const column = index % columns;
      const row = (index - column) / columns;
      const lick = noise(column * 0.42 + 9, row * 0.3 + time * 2.6);
      const flame = Math.min(1, fuel * (0.2 + 1.5 * lick * lick));
      if (flame > heat[index]) heat[index] = flame;
    }
    const fresh = 1 - (now - pointerMovedAt) / 420;
    if (fresh > 0) {
      const column = Math.floor(pointerX / pitch);
      const row = Math.floor(pointerY / pitch);
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const x = column + dx;
          const y = row + dy;
          if (x < 0 || y < 0 || x >= columns || y >= rows) continue;
          const glow = fresh ** 0.5 * Math.exp(-(dx * dx + dy * dy) / 3.4);
          const index = y * columns + x;
          if (glow > heat[index]) heat[index] = glow;
        }
      }
    }
  }

  function moveSparks(now: number, elapsed: number) {
    if (!sparkPen) return;
    sparkPen.clearRect(0, 0, width, height);
    const seconds = elapsed / 1000;
    sparks = sparks.filter((spark) => now - spark.born < spark.life);
    for (const spark of sparks) {
      const age = (now - spark.born) / spark.life;
      let x = spark.x;
      let y = spark.y;
      let glow = spark.heat;
      let size = spark.size;
      if (spark.gathers) {
        // They pick up speed on the way and swirl a little.
        const way = age ** 2.4;
        const swirl = Math.sin(way * Math.PI) * 0.22;
        x += spark.speedX * way - spark.speedY * swirl;
        y += spark.speedY * way + spark.speedX * swirl;
        glow *= 0.35 + 0.65 * age;
      } else {
        const drag = Math.exp(-seconds * 1.7);
        spark.speedX =
          spark.speedX * drag +
          (noise(spark.y * 0.012, now * 0.0006 + spark.size) - 0.5) *
            90 *
            seconds;
        spark.speedY = spark.speedY * drag - 46 * seconds;
        spark.x += spark.speedX * seconds;
        spark.y += spark.speedY * seconds;
        x = spark.x;
        y = spark.y;
        glow *= (1 - age) ** 0.7;
        size *= 1 - 0.45 * age;
      }
      const column = Math.floor(x / pitch);
      const row = Math.floor(y / pitch);
      if (column < 0 || row < 0 || column >= columns || row >= rows) continue;
      const index = row * columns + column;
      const shown = field[index * FIELD_SIZE + 8];
      // A passing spark warms the cell under it, which leaves a short trail.
      if (glow * 0.5 > heat[index]) heat[index] = glow * 0.5;
      const tone = Math.min(255, Math.round(glow * 255)) * 3;
      sparkPen.globalAlpha =
        Math.min(1, glow * 1.5) * Math.min(1, age * 9) * shown;
      sparkPen.fillStyle = `rgb(${ramp[tone]} ${ramp[tone + 1]} ${ramp[tone + 2]})`;
      sparkPen.fillRect(
        Math.round(x - size / 2),
        Math.round(y - size / 2),
        Math.max(1, Math.round(size)),
        Math.max(1, Math.round(size)),
      );
    }
    sparkPen.globalAlpha = 1;
  }

  /** Starts whatever is due: the opening, the pulses and the rising embers. */
  function direct(now: number, elapsed: number) {
    const age = now - opened;
    if (!blasted && age >= GATHER_MS) {
      blasted = true;
      pulsedAt = now;
      const heart = centerY + markSize * 0.1;
      const farthest = Math.hypot(
        Math.max(centerX, width - centerX),
        Math.max(centerY, height - centerY),
      );
      shock(centerX, heart, now, {
        life: BLAST_MS,
        reach: farthest * 1.12,
        strength: 1,
        width: 0.05,
      });
      shock(centerX, heart, now + 260, {
        life: BLAST_MS * 1.15,
        reach: farthest,
        strength: 0.5,
        width: 0.03,
      });
      scatter(centerX, heart, now, 150, Math.min(1500, farthest * 1.7));
    }
    if (!blasted) return;
    busyLevel += ((busy ? 1 : 0) - busyLevel) * (1 - Math.exp(-elapsed / 260));
    if (now - pulsedAt > (busy ? BUSY_PULSE_EVERY_MS : PULSE_EVERY_MS)) {
      pulsedAt = now;
      shock(centerX, centerY + markSize * 0.1, now, {
        life: busy ? 1500 : 2600,
        reach: Math.max(width, height) * (busy ? 0.75 : 0.9),
        strength: busy ? 0.62 : 0.42,
        width: 0.04,
      });
      livelyUntil = Math.max(livelyUntil, now + 2600);
      if (busy) gather(now, 26, 760);
      else scatter(centerX, centerY + markSize * 0.1, now, 14, 320);
    }
    owedEmbers += (elapsed / 1000) * (19 + 26 * busyLevel);
    while (owedEmbers >= 1) {
      owedEmbers -= 1;
      // Two thirds rise from the mark, the rest from below the page's edge.
      const fromMark = Math.random() < 0.66;
      addSpark({
        x: fromMark
          ? centerX + (Math.random() - 0.5) * markSize * 0.95
          : Math.random() * width,
        y: fromMark
          ? centerY + (Math.random() - 0.3) * markSize * 0.7
          : height * (0.55 + Math.random() * 0.45),
        speedX: (Math.random() - 0.5) * 40,
        speedY: -50 - Math.random() * 120,
        born: now,
        life: 1500 + Math.random() * 2600,
        size: 2 + Math.random() ** 2.2 * pitch * 0.55,
        heat: 0.62 + Math.random() * 0.38,
        gathers: false,
      });
    }
  }

  function paint(now: number) {
    if (columns === 0) return;
    const animated = !reducedMotion.matches;
    if (opened < 0) {
      opened = now;
      livelyUntil = now + OPENING_MS;
      if (animated) gather(now, 90, GATHER_MS);
    }
    // Coming back to the tab must not replay the time that was missed.
    const elapsed = Math.min(100, now - paintedAt);
    paintedAt = now;
    const time = animated ? now / 1000 : 28;
    if (now - driftedAt >= DRIFT_EVERY_MS || !animated) {
      driftedAt = now;
      driftLight(time);
    }
    shocks = shocks.filter((ring) => now - ring.born < ring.life);
    if (animated) {
      direct(now, elapsed);
      if (now - burnedAt > 400) burnedAt = now - BURN_STEP_MS;
      while (now - burnedAt >= BURN_STEP_MS) {
        burnedAt += BURN_STEP_MS;
        burn(heat, columns, rows);
        feedFire(time, now, blasted ? 1 : 0);
      }
      moveSparks(now, elapsed);
    } else {
      heat.fill(0);
      shocks = [];
      sparks = [];
      sparkPen?.clearRect(0, 0, width, height);
    }

    const blastAge = (now - opened - GATHER_MS) / BLAST_MS;
    const farthest =
      Math.hypot(
        Math.max(centerX, width - centerX),
        Math.max(centerY, height - centerY),
      ) / height;
    const opening = animated && blastAge < 1.1;
    const revealed = shockProgress(blastAge) * farthest * 1.12;
    // Just before the blast only the heart of the mark glows.
    const charge = opening
      ? smoothstep(0.1, 1, (now - opened) / GATHER_MS) *
        (1 - smoothstep(0, 0.12, blastAge))
      : 0;
    const rings = shocks
      .filter((ring) => now >= ring.born)
      .map((ring) => {
        const age = (now - ring.born) / ring.life;
        return {
          x: ring.x,
          y: ring.y,
          radius: (shockProgress(age) * ring.reach) / height,
          strength: ring.strength * (1 - age) ** 0.9,
          width: ring.width * (0.6 + age),
        };
      });

    const [bloom, cells, cores] = images.map((image) => image.data);
    for (let index = 0; index < columns * rows; index += 1) {
      const cell = index * FIELD_SIZE;
      const radius = field[cell + 7];
      const phase = field[cell + 10];
      const ragged = field[cell + 11];
      const mark =
        field[cell + 3] *
        (0.9 + 0.1 * Math.sin(time * 1.1 + phase * 6.3) + 0.12 * busyLevel);
      // Flames thin out right beside the mark, so its shape stays readable.
      const flame =
        heat[index] * (0.8 - 0.62 * Math.min(1, field[cell + 9] * 2.2));
      let level = Math.max(
        1 - (1 - Math.min(1, drifts[index])) * (1 - Math.min(1, flame)),
        mark,
        field[cell + 9] * 0.62,
      );
      if (opening) {
        level *= smoothstep(-0.02, 0.05, revealed - radius + ragged);
      }
      if (rings.length) {
        const column = index % columns;
        const x = (column + 0.5) * pitch;
        const y = ((index - column) / columns + 0.5) * pitch;
        for (const ring of rings) {
          const behind =
            ring.radius -
            Math.hypot(x - ring.x, y - ring.y) / height +
            ragged * (0.4 + ring.radius);
          if (behind < -ring.width * 2 || behind > ring.width * 7) continue;
          const front =
            behind < 0
              ? Math.exp(-((behind / (ring.width * 0.5)) ** 2))
              : Math.exp(-behind / (ring.width * 1.7));
          // Single cells crackle in the wake of the front.
          const crackle = behind > ring.width ? 0.45 + 0.9 * phase : 1;
          level = Math.max(
            level,
            Math.min(1, level * 0.6 + ring.strength * front * crackle),
          );
        }
      }
      if (charge > 0) {
        const heart = Math.hypot(
          field[cell + 5] * radius,
          field[cell + 6] * radius - (markSize * 0.1) / height,
        );
        level = Math.max(
          level,
          charge * Math.exp(-((heart / ((markSize / height) * 0.16)) ** 2)),
        );
      }
      level = Math.min(1, Math.max(0, level * field[cell + 8]));

      const pixel = index * 4;
      const tone = Math.round(level * 255) * 3;
      const hot = Math.min(255, Math.round(level * 310) + 18) * 3;
      bloom[pixel] = ramp[tone];
      bloom[pixel + 1] = ramp[tone + 1];
      bloom[pixel + 2] = ramp[tone + 2];
      bloom[pixel + 3] = Math.min(255, level ** 0.9 * 300);
      cells[pixel] = ramp[tone];
      cells[pixel + 1] = ramp[tone + 1];
      cells[pixel + 2] = ramp[tone + 2];
      cells[pixel + 3] = smoothstep(0.24, 0.7, level) * 255;
      cores[pixel] = ramp[hot];
      cores[pixel + 1] = ramp[hot + 1];
      cores[pixel + 2] = ramp[hot + 2];
      cores[pixel + 3] = smoothstep(0.02, 0.3, level) * 255;
    }
    contexts.forEach((context, layer) => {
      context?.putImageData(images[layer], 0, 0);
    });
    root.dataset.ready = "true";
  }

  function tick(now: number) {
    frame = 0;
    if (disposed) return;
    paint(now);
    if (reducedMotion.matches || document.hidden) return;
    // Full speed while something is happening, half of it while it burns.
    if (now < livelyUntil || busy) schedule();
    else timer = setTimeout(schedule, REST_FRAME_MS - 12);
  }

  function schedule() {
    clearTimeout(timer);
    timer = undefined;
    if (!frame && !disposed) frame = requestAnimationFrame(tick);
  }

  function onPointerMove(event: PointerEvent) {
    if (event.pointerType === "touch" || reducedMotion.matches) return;
    const bounds = root.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    const now = performance.now();
    // A pointer that comes back after a while has not crossed the page.
    if (now - pointerMovedAt < 200)
      pointerTravel += Math.hypot(x - pointerX, y - pointerY);
    pointerX = x;
    pointerY = y;
    pointerMovedAt = now;
    if (blasted && pointerTravel > 46) {
      pointerTravel = 0;
      scatter(x, y, now, 2, 130);
    }
    livelyUntil = Math.max(livelyUntil, pointerMovedAt + 700);
    schedule();
  }

  function onPointerDown(event: PointerEvent) {
    if (reducedMotion.matches || !blasted) return;
    // The form and its dialogs keep their clicks to themselves.
    if (
      event.target instanceof Element &&
      event.target.closest(".login-card, [role=dialog], button, a")
    )
      return;
    const bounds = root.getBoundingClientRect();
    const now = performance.now();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    shock(x, y, now, {
      life: 1500,
      reach: Math.max(width, height) * 0.55,
      strength: 0.85,
      width: 0.034,
    });
    scatter(x, y, now, 34, 620);
    livelyUntil = Math.max(livelyUntil, now + 1700);
    schedule();
  }

  // The form marks itself as busy while it signs in; the fire answers to that.
  const busyObserver = new MutationObserver(() => {
    const next = page.querySelector("form[aria-busy=true]") !== null;
    if (next === busy) return;
    busy = next;
    if (busy) pulsedAt = Number.NEGATIVE_INFINITY;
    schedule();
  });
  busyObserver.observe(page, {
    attributes: true,
    attributeFilter: ["aria-busy"],
    subtree: true,
  });
  const resizeObserver = new ResizeObserver(() => {
    layout();
    schedule();
  });
  resizeObserver.observe(root);
  page.addEventListener("pointermove", onPointerMove, { passive: true });
  page.addEventListener("pointerdown", onPointerDown, { passive: true });
  document.addEventListener("visibilitychange", schedule);
  reducedMotion.addEventListener("change", schedule);

  return () => {
    disposed = true;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    busyObserver.disconnect();
    resizeObserver.disconnect();
    page.removeEventListener("pointermove", onPointerMove);
    page.removeEventListener("pointerdown", onPointerDown);
    document.removeEventListener("visibilitychange", schedule);
    reducedMotion.removeEventListener("change", schedule);
  };
}
