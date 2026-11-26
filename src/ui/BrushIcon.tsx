// A brush drawn as itself: its dab on a small canvas (preset tiles, the options bar's chip), by brush.ts's drawing.
import { useEffect, useRef } from 'react';
import { drawBrushIcon, type BrushShape } from '../brush';

export function BrushIcon({ shape, color, className }: { shape: BrushShape; color: string; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => { if (ref.current) drawBrushIcon(ref.current, shape, color); }, [shape, color]);
  return <canvas ref={ref} className={className ? `brushicon ${className}` : 'brushicon'} aria-hidden="true" />;
}
