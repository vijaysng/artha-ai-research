import React from "react";
import { Text, View } from "react-native";
import Svg, { Line, Path, Rect, Text as SvgText } from "react-native-svg";
import { computeChartOverlays, OHLCVBar } from "../engine/technicalEngine";
import { colors } from "../theme/tokens";

interface CandleProps {
  bars: OHLCVBar[];
  supports?: number[];
  resistances?: number[];
  showSMA200?: boolean;
  showBB?: boolean;
  width?: number;
  height?: number;
}

export function CandlestickSvgChart({
  bars,
  supports = [],
  resistances = [],
  showSMA200 = true,
  showBB = false,
  width = 340,
  height = 230,
}: CandleProps) {
  if (!bars || bars.length < 20) {
    return (
      <View
        style={{
          height: 140,
          borderRadius: 8,
          backgroundColor: "#0E141C",
          justifyContent: "center",
          alignItems: "center",
          paddingHorizontal: 16,
        }}
      >
        <Text style={{ color: colors.amber, fontWeight: "700", fontSize: 12.5 }}>Awaiting Real Market Bars</Text>
        <Text style={{ color: colors.textDim, fontSize: 11, textAlign: "center", marginTop: 4 }}>
          ArthaAI v3 never displays fake candles. Tap ↻ Sync to load real Yahoo Finance EOD history.
        </Text>
      </View>
    );
  }

  const series = computeChartOverlays(bars, 75);
  const padL = 6;
  const padR = 52;
  const padT = 12;
  const padB = 22;
  const priceH = (height - padT - padB) * 0.78;
  const volTop = padT + priceH + 6;
  const volH = height - padB - volTop;
  const plotW = width - padL - padR;

  let minP = Infinity;
  let maxP = -Infinity;
  let maxV = 1;
  for (const b of series) {
    if (b.low < minP) minP = b.low;
    if (b.high > maxP) maxP = b.high;
    if (b.volume > maxV) maxV = b.volume;
    if (showSMA200 && b.sma200) {
      minP = Math.min(minP, b.sma200);
      maxP = Math.max(maxP, b.sma200);
    }
    if (showBB) {
      if (b.bbLower) minP = Math.min(minP, b.bbLower);
      if (b.bbUpper) maxP = Math.max(maxP, b.bbUpper);
    }
  }
  const pp = (maxP - minP) * 0.06 || 1;
  minP -= pp;
  maxP += pp;

  const yOf = (p: number) => padT + ((maxP - p) / (maxP - minP)) * priceH;
  const step = plotW / series.length;
  const bodyW = Math.max(2, step * 0.58);
  const xOf = (i: number) => padL + i * step + step / 2;

  const makeLinePath = (key: "sma20" | "sma50" | "sma200" | "bbUpper" | "bbLower") => {
    let d = "";
    series.forEach((b, i) => {
      const v = b[key];
      if (v == null) return;
      d += d === "" ? `M ${xOf(i)} ${yOf(v)}` : ` L ${xOf(i)} ${yOf(v)}`;
    });
    return d;
  };

  return (
    <Svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
      <Rect x={0} y={0} width={width} height={height} fill="#0E141C" rx={8} />
      {[0, 0.25, 0.5, 0.75, 1].map((g, idx) => {
        const y = padT + priceH * g;
        const pv = maxP - (maxP - minP) * g;
        return (
          <React.Fragment key={idx}>
            <Line x1={padL} y1={y} x2={width - padR} y2={y} stroke="#233040" strokeWidth={0.7} />
            <SvgText x={width - padR + 4} y={y + 3} fill="#7A8DA1" fontSize={9}>
              {`₹${Math.round(pv)}`}
            </SvgText>
          </React.Fragment>
        );
      })}
      {supports.slice(0, 1).map((s, i) =>
        s >= minP && s <= maxP ? (
          <Line key={`s-${i}`} x1={padL} y1={yOf(s)} x2={width - padR} y2={yOf(s)} stroke={colors.green} strokeDasharray="3,3" strokeWidth={1} opacity={0.65} />
        ) : null
      )}
      {resistances.slice(0, 1).map((r, i) =>
        r >= minP && r <= maxP ? (
          <Line key={`r-${i}`} x1={padL} y1={yOf(r)} x2={width - padR} y2={yOf(r)} stroke={colors.red} strokeDasharray="3,3" strokeWidth={1} opacity={0.65} />
        ) : null
      )}
      {showBB ? (
        <>
          <Path d={makeLinePath("bbUpper")} stroke="#94A3B8" strokeDasharray="2,2" strokeWidth={0.9} fill="none" />
          <Path d={makeLinePath("bbLower")} stroke="#94A3B8" strokeDasharray="2,2" strokeWidth={0.9} fill="none" />
        </>
      ) : null}
      {series.map((b, i) => {
        const x = xOf(i);
        const bull = b.close >= b.open;
        const col = bull ? colors.green : colors.red;
        const top = yOf(Math.max(b.open, b.close));
        const bot = yOf(Math.min(b.open, b.close));
        const vh = (b.volume / maxV) * volH;
        return (
          <React.Fragment key={i}>
            <Line x1={x} y1={yOf(b.high)} x2={x} y2={yOf(b.low)} stroke={col} strokeWidth={1} />
            <Rect x={x - bodyW / 2} y={top} width={bodyW} height={Math.max(1.5, bot - top)} fill={col} />
            <Rect x={x - bodyW / 2} y={volTop + volH - vh} width={bodyW} height={Math.max(1, vh)} fill={col} opacity={0.32} />
          </React.Fragment>
        );
      })}
      <Path d={makeLinePath("sma20")} stroke={colors.blue} strokeWidth={1.2} fill="none" />
      <Path d={makeLinePath("sma50")} stroke={colors.amber} strokeWidth={1.2} fill="none" />
      {showSMA200 ? <Path d={makeLinePath("sma200")} stroke="#CBD5E1" strokeWidth={1.4} fill="none" /> : null}
      <SvgText x={padL + 4} y={height - 6} fill="#66788C" fontSize={9}>
        {series[0].time.slice(2)}
      </SvgText>
      <SvgText x={width - padR - 42} y={height - 6} fill="#66788C" fontSize={9}>
        {series[series.length - 1].time.slice(2)}
      </SvgText>
    </Svg>
  );
}

export function EquityCurveSvg({
  curve,
  width = 340,
  height = 175,
}: {
  curve: Array<{ date: string; strategy: number; benchmark: number }>;
  width?: number;
  height?: number;
}) {
  if (!curve || curve.length < 2) {
    return (
      <View style={{ height: 110, borderRadius: 8, backgroundColor: "#0E141C", justifyContent: "center", alignItems: "center", paddingHorizontal: 14 }}>
        <Text style={{ color: colors.amber, fontWeight: "700", fontSize: 12 }}>Backtest awaits real 2y/5y bars</Text>
        <Text style={{ color: colors.textDim, fontSize: 11, textAlign: "center", marginTop: 3 }}>
          Tap ↻ Sync to load real Yahoo Finance history for all 50 stocks.
        </Text>
      </View>
    );
  }
  const padL = 36;
  const padR = 12;
  const padT = 18;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const p of curve) {
    minV = Math.min(minV, p.strategy, p.benchmark);
    maxV = Math.max(maxV, p.strategy, p.benchmark);
  }
  const mp = (maxV - minV) * 0.1 || 2;
  minV -= mp;
  maxV += mp;

  const xOf = (i: number) => padL + (i / (curve.length - 1)) * plotW;
  const yOf = (v: number) => padT + ((maxV - v) / (maxV - minV)) * plotH;
  const line = (key: "strategy" | "benchmark") =>
    curve.map((p, i) => `${i === 0 ? "M" : "L"} ${xOf(i)} ${yOf(p[key])}`).join(" ");

  return (
    <Svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
      <Rect x={0} y={0} width={width} height={height} fill="#0E141C" rx={8} />
      {[0, 0.5, 1].map((g, i) => {
        const y = padT + plotH * g;
        return (
          <React.Fragment key={i}>
            <Line x1={padL} y1={y} x2={width - padR} y2={y} stroke="#233040" strokeWidth={0.7} />
            <SvgText x={4} y={y + 3} fill="#7A8DA1" fontSize={9}>
              {(maxV - (maxV - minV) * g).toFixed(0)}
            </SvgText>
          </React.Fragment>
        );
      })}
      <Path d={line("benchmark")} stroke="#64748B" strokeDasharray="4,3" strokeWidth={1.6} fill="none" />
      <Path d={line("strategy")} stroke={colors.green} strokeWidth={2.2} fill="none" />
      <SvgText x={padL + 6} y={12} fill={colors.green} fontSize={9}>— Strategy</SvgText>
      <SvgText x={padL + 66} y={12} fill="#94A3B8" fontSize={9}>--- NIFTY 50</SvgText>
      <SvgText x={padL} y={height - 6} fill="#66788C" fontSize={9}>{curve[0].date.slice(2)}</SvgText>
      <SvgText x={width - padR - 42} y={height - 6} fill="#66788C" fontSize={9}>{curve[curve.length - 1].date.slice(2)}</SvgText>
    </Svg>
  );
}
