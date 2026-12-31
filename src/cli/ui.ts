// Not util.styleText: this must also load on a Node that is too old, to say so.
const STYLES = { green: [32, 39], yellow: [33, 39], red: [31, 39], bold: [1, 22], dim: [2, 22] } as const;
const paint = (style: keyof typeof STYLES, s: string): string =>
  process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[${STYLES[style][0]}m${s}\x1b[${STYLES[style][1]}m` : s;

export const ok = (msg: string): void => console.log(`${paint("green", "✔")} ${msg}`);
export const warn = (msg: string): void => console.log(`${paint("yellow", "!")} ${msg}`);
export const fail = (msg: string): void => console.log(`${paint("red", "✗")} ${msg}`);
export const bold = (s: string): string => paint("bold", s);
export const dim = (s: string): string => paint("dim", s);

export function tokens(n: number): string {
  return n < 1000 ? String(n) : n < 1_000_000 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1_000_000).toFixed(2)}M`;
}

/** Redraw one status line on a terminal; stay silent when output is captured. */
export function progress(label: string): (done: number, total: number) => void {
  let last = 0;
  return (done, total) => {
    if (!process.stdout.isTTY || Date.now() - last < 200) return;
    last = Date.now();
    process.stdout.write(`\r${label} ${total ? `${Math.floor((done / total) * 100)}%` : `${(done / 1e6).toFixed(0)} MB`}   `);
    if (total && done >= total) process.stdout.write("\n");
  };
}
