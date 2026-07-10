// CursorCapture.js — timestamped cursor telemetry storage (raw, unsmoothed).

/**
 * @typedef {{ t: number, x: number, y: number, buttons?: number }} CursorSample
 */

export class CursorCapture {
  constructor() {
    /** @type {CursorSample[]} */
    this.samples = [];
    /** @type {CursorSample[]} */
    this.clicks = [];
    /** @type {CursorSample[]} */
    this.mouseups = [];
  }

  /**
   * @param {CursorSample} sample
   */
  addSample(sample) {
    if (!sample || !Number.isFinite(sample.t)) return;
    this.samples.push({
      t: sample.t,
      x: sample.x,
      y: sample.y,
      buttons: sample.buttons || 0,
    });
  }

  /**
   * @param {CursorSample} click
   */
  addClick(click) {
    if (!click || !Number.isFinite(click.t)) return;
    this.clicks.push({
      t: click.t,
      x: click.x,
      y: click.y,
      button: click.button,
      buttons: click.buttons,
    });
  }

  /**
   * @param {CursorSample} mouseup
   */
  addMouseup(mouseup) {
    if (!mouseup || !Number.isFinite(mouseup.t)) return;
    this.mouseups.push({
      t: mouseup.t,
      x: mouseup.x,
      y: mouseup.y,
      button: mouseup.button,
      buttons: mouseup.buttons,
    });
  }

  clear() {
    this.samples = [];
    this.clicks = [];
    this.mouseups = [];
  }

  toPayload() {
    return {
      cursor: this.samples,
      clicks: this.clicks,
      mouseups: this.mouseups,
    };
  }

  /**
   * @param {{ cursor?: CursorSample[], clicks?: CursorSample[], mouseups?: CursorSample[] }} data
   */
  static fromPayload(data) {
    const cap = new CursorCapture();
    for (const s of data.cursor || []) cap.addSample(s);
    for (const c of data.clicks || []) cap.addClick(c);
    for (const m of data.mouseups || []) cap.addMouseup(m);
    return cap;
  }
}
