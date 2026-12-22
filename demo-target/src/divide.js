export function divide(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    throw new TypeError("Operands must be finite numbers");
  }
  if (b === 0) {
    throw new RangeError("Divisor must not be zero");
  }
  return a / b;
}
