export const colors = {
  bg: "#0B1016",
  surface: "#121922",
  surfaceElev: "#18222E",
  border: "#233040",
  text: "#EEF3F8",
  textMuted: "#93A4B7",
  textDim: "#66788C",
  green: "#10B981",
  greenSoft: "rgba(16,185,129,0.16)",
  red: "#EF4444",
  redSoft: "rgba(239,68,68,0.16)",
  amber: "#F59E0B",
  amberSoft: "rgba(245,158,11,0.16)",
  blue: "#38BDF8",
  blueSoft: "rgba(56,189,248,0.16)",
};

export function scoreColor(score: number): string {
  if (score >= 65) return colors.green;
  if (score >= 54) return colors.blue;
  if (score >= 44) return colors.amber;
  return colors.red;
}

export function fmtINR(val?: number | null): string {
  if (val == null || Number.isNaN(val)) return "—";
  return `₹${Number(val).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
