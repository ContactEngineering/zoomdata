/** Length units of the scale bar, largest first: name and metres */
const UNITS: [string, number][] = [
  ['km', 1e3],
  ['m', 1],
  ['mm', 1e-3],
  ['µm', 1e-6],
  ['nm', 1e-9],
  ['pm', 1e-12],
];

/** Round to 1, 2 or 5 times a power of ten */
function niceRound(value: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const normalized = value / magnitude;

  let nice: number;
  if (normalized < 1.5) nice = 1;
  else if (normalized < 3.5) nice = 2;
  else if (normalized < 7.5) nice = 5;
  else nice = 10;

  return nice * magnitude;
}

/**
 * Round physical length for a scale bar of about 100 CSS pixels, e.g. to
 * draw a scale bar of one's own.
 *
 * @param pixelsPerMeter - Image pixels per metre (descriptor PixelsPerMeter.Width)
 * @param k - Scale of the view: CSS pixels per image pixel
 * @returns Width of the bar in CSS pixels, and the length it stands for
 */
export function scaleBarLength(
  pixelsPerMeter: number,
  k: number,
): { width: number; label: string } {
  const metersPerPixel = 1 / (pixelsPerMeter * k);
  const length = niceRound(100 * metersPerPixel);
  // The largest unit that gives at least 1, up to rounding errors
  const [name, meters] = UNITS.find(([, m]) => length >= m * (1 - 1e-9)) ?? UNITS[UNITS.length - 1];
  return {
    width: length / metersPerPixel,
    label: `${Number((length / meters).toPrecision(3))} ${name}`,
  };
}

/**
 * Scale bar: sets the width of a bar element and the text of a label
 * element to a round physical length.
 */
export class Scalebar {
  /**
   * @param bar - Element whose CSS width is set to the bar length
   * @param label - Element showing the length
   * @param pixelsPerMeter - Image pixels per metre (descriptor PixelsPerMeter.Width)
   */
  constructor(
    private readonly bar: HTMLElement,
    private readonly label: HTMLElement,
    private readonly pixelsPerMeter: number,
  ) {}

  /**
   * @param k - Scale of the view: CSS pixels per image pixel
   */
  update(k: number): void {
    const { width, label } = scaleBarLength(this.pixelsPerMeter, k);
    this.bar.style.width = `${width}px`;
    this.label.textContent = label;
  }
}
