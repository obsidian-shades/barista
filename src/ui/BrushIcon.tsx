// A brush drawn as itself: its dab on a small canvas (preset tiles, the options bar's chip) and a short stroke through
// the whole brush (Brush Settings' preview). Both use brush.ts's drawing, so a preset's picture is what its fields say.
import { useEffect, useRef } from 'react';
import { drawBrushIcon, drawBrushPreview, type BrushShape } from '../brush';

export function BrushIcon({ shape, color, className }: { shape: BrushShape; color: string; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => { if (ref.current) drawBrushIcon(ref.current, shape, color); }, [shape, color]);
  return <canvas ref={ref} className={className ? `brushicon ${className}` : 'brushicon'} aria-hidden="true" />;
}

/** The modal's preview: a stroke that eases pressure in and out, so the pressure switches show their effect. */
export function BrushPreview({ shape, color }: { shape: BrushShape; color: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    drawBrushPreview(ref.current, shape, color);
    // a resize (the dock, the window) gives the canvas a new width: draw again at the new size
    const ro = new ResizeObserver(() => { if (ref.current) drawBrushPreview(ref.current, shape, color); });
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, [shape, color]);
  return <canvas ref={ref} className="brushpreview" aria-label="Brush preview" />;
}
