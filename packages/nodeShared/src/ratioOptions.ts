export function ratioStyle(value: string, size = 16) {
  const [width, height] = value.split(":").map(Number);
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 1;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 1;
  return {
    width: `${size * Math.min(safeWidth / safeHeight, 1)}px`,
    height: `${size * Math.min(safeHeight / safeWidth, 1)}px`,
  };
}
