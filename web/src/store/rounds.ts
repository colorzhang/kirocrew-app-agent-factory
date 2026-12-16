// Round views (lib/rounds.ts) bound to the stores: live from the run store, or at the replay cursor from the timeline.
import { useMemo } from 'react';
import { roundViews, type RoundView } from '../lib/rounds';
import { useCounters, useIterations, useLiveT } from './run';
import { useSample } from './timeline';

/** One view per round, oldest first. Live it re-renders every `intervalMs` while the run is running (durations tick). */
export function useRoundViews(intervalMs = 1000): RoundView[] {
  const iterations = useIterations();
  const counters = useCounters();
  const sample = useSample();
  const liveT = useLiveT(intervalMs);
  return useMemo(
    () => roundViews(iterations, sample
      ? { counters: sample.series, t: sample.t, featuresTotal: counters.features_total, featuresPassed: sample.passedCount, replay: true }
      : { counters, t: liveT, featuresTotal: counters.features_total, featuresPassed: counters.features_passed }),
    [iterations, counters, sample, liveT],
  );
}
