"use client";

import { useEffect, useRef } from "react";
import { createLedMatrix } from "@/components/led-matrix";
import { cn } from "@/lib/utils";

/**
 * A full-bleed wall of glowing cells that ignites from the Aeralyth mark, lit
 * up where `data-led-anchor` reserves room. Afterwards the mark burns, embers
 * rise and the pointer leaves a trail. A form with `aria-busy` fans the fire.
 */
export function LedMatrixBackground({ className }: { className?: string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const bloomRef = useRef<HTMLCanvasElement>(null);
  const cellsRef = useRef<HTMLCanvasElement>(null);
  const coresRef = useRef<HTMLCanvasElement>(null);
  const sparksRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const root = rootRef.current;
    const bloom = bloomRef.current;
    const cells = cellsRef.current;
    const cores = coresRef.current;
    const sparks = sparksRef.current;
    if (!root || !bloom || !cells || !cores || !sparks) return;
    return createLedMatrix(root, { bloom, cells, cores, sparks });
  }, []);

  return (
    <div
      ref={rootRef}
      className={cn("led-matrix", className)}
      aria-hidden="true"
    >
      <canvas ref={bloomRef} className="led-matrix-bloom" />
      <canvas ref={cellsRef} className="led-matrix-cells" />
      <canvas ref={coresRef} className="led-matrix-cores" />
      <canvas ref={sparksRef} className="led-matrix-sparks" />
    </div>
  );
}
