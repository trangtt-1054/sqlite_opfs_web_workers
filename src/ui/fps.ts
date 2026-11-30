/**
 * The point of the whole architecture, made visible: this counter is driven by
 * requestAnimationFrame on the main thread. If SQLite ran here instead of in a
 * worker, it would flatline every time you pressed Run.
 */
export function startFpsMeter(onSample: (fps: number, worstRecent: number) => void): void {
  let frames = 0;
  let last = performance.now();
  let worst = 60;
  let worstResetAt = last;

  const tick = (now: number) => {
    frames++;
    if (now - last >= 500) {
      const fps = Math.round((frames * 1000) / (now - last));
      frames = 0;
      last = now;
      worst = Math.min(worst, fps);
      if (now - worstResetAt > 10_000) {
        worst = fps;
        worstResetAt = now;
      }
      onSample(fps, worst);
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
