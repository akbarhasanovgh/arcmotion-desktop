// RecordingClock.js — monotonic recording timeline shared by capture + video.

/**
 * Monotonic clock anchored at record start. All cursor samples use
 * `elapsed(nowMs)` relative to the single `recordingStartTime`.
 */
export class RecordingClock {
  constructor() {
    /** @type {number|null} */
    this._startMs = null;
  }

  /** @param {number} [startMs] wall-clock ms (Date.now()) */
  start(startMs = Date.now()) {
    this._startMs = startMs;
    return this._startMs;
  }

  reset() {
    this._startMs = null;
  }

  get startMs() {
    return this._startMs;
  }

  started() {
    return this._startMs != null;
  }

  /**
   * Elapsed recording time in ms.
   * @param {number} [nowMs]
   */
  elapsed(nowMs = Date.now()) {
    if (this._startMs == null) return 0;
    return Math.max(0, nowMs - this._startMs);
  }
}
