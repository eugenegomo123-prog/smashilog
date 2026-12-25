import { useMemo } from "react";
import { qrGrid } from "../qr";

// A QR code drawn by the app itself (see ../qr.ts): dark squares on white, with the
// white border scanners need, whatever the page's colours are.
const BORDER = 4;

// `size` is about how wide it should be: every square gets a whole number of pixels, so
// the edges stay sharp and phones read it from further away.
export function QrCode({ value, size = 240, label }: { value: string; size?: number; label: string }) {
  const { path, side } = useMemo(() => {
    const grid = qrGrid(value);
    const squares = grid.flatMap((row, y) =>
      row.map((dark, x) => (dark ? `M${x + BORDER} ${y + BORDER}h1v1h-1z` : "")),
    );
    return { path: squares.join(""), side: grid.length + BORDER * 2 };
  }, [value]);
  const width = Math.max(3, Math.round(size / side)) * side;
  return (
    <svg className="qr" role="img" aria-label={label} width={width} height={width} viewBox={`0 0 ${side} ${side}`}>
      <rect width={side} height={side} fill="#fff" />
      <path d={path} fill="#0b1220" shapeRendering="crispEdges" />
    </svg>
  );
}
