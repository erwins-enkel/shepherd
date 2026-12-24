<script lang="ts">
  // The busiest day as a meadow with exactly `count` sheep, sized so that they all fit.
  let { count, label, width, room }: { count: number; label: string; width: number; room: number } =
    $props();

  /** One sheep with elbow room, in drawing units. */
  const CELL_W = 26;
  const CELL_H = 25;
  /** Sky above the meadow, and the strip the Next button covers. */
  const TOP = 34;
  const BOTTOM = 92;
  const MAX_SCALE = 3.2;

  const height = $derived(Math.max(220, Math.min(400, room)));
  const areaW = $derived(width - 24);
  const areaH = $derived(height - TOP - BOTTOM);

  /** The column count that lets the sheep be largest. */
  const grid = $derived.by(() => {
    let best = { cols: 1, scale: 0 };
    for (let cols = 1; cols <= count; cols++) {
      const rows = Math.ceil(count / cols);
      const scale = Math.min(areaW / (cols * CELL_W), areaH / (rows * CELL_H), MAX_SCALE);
      if (scale > best.scale) best = { cols, scale };
    }
    return best;
  });

  /** A small fixed wobble per sheep, so the crowd isn't a table but looks the same every time. */
  const wobble = (i: number, salt: number) => ((i * salt) % 7) / 7 - 0.5;

  const sheep = $derived.by(() => {
    const { cols, scale } = grid;
    const rows = Math.ceil(count / cols);
    const stepX = areaW / cols;
    const stepY = Math.min(areaH / rows, CELL_H * scale * 1.3);
    return Array.from({ length: count }, (_, i) => ({
      x: 12 + ((i % cols) + 0.5 + wobble(i, 3) * 0.25) * stepX,
      y: TOP + (Math.floor(i / cols) + 0.5 + wobble(i, 5) * 0.2) * stepY,
    }));
  });
  /** One of them is the black sheep. */
  const odd = $derived(Math.floor(count * 0.7));
</script>

<svg role="img" aria-label={label} {width} {height} viewBox="0 0 {width} {height}">
  <path
    fill="var(--hill)"
    d="M0 26 C{width * 0.28} -4 {width * 0.62} 30 {width} 8 V{height} H0 Z"
  />
  {#each sheep as s, i (i)}
    <g data-sheep transform="translate({s.x} {s.y}) scale({grid.scale})">
      <path d="M-4 3v6M3 3v6" stroke="var(--ink)" stroke-width="2" />
      <ellipse rx="8.5" ry="6" fill={i === odd ? "var(--ink)" : "var(--wool)"} />
      <ellipse cx="-8" cy="-1" rx="3.2" ry="4" fill="var(--ink)" />
    </g>
  {/each}
</svg>

<style>
  svg {
    display: block;
  }
</style>
