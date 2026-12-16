import { roundTone } from '../lib/rounds';
import { Pill, type PillProps } from './Pill';

export interface RoundBadgeProps extends Pick<PillProps, 'size' | 'variant' | 'className' | 'title' | 'pulse'> {
  /** Round number, 1 … */
  n: number;
}

/** "R2" in the round's identity color — the same mark wherever a round is named. */
export function RoundBadge({ n, size = 'sm', ...rest }: RoundBadgeProps) {
  return <Pill tone={roundTone(n)} size={size} {...rest}><span className="mono">R{n}</span></Pill>;
}
