import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Flex, SimpleGrid, Text, VStack } from '@chakra-ui/react';
import { FormattedMessage } from 'react-intl';
import { PageLayout } from '../ui/layout/page-layout';
import { PageMeta } from '../ui/components/page-meta';
import { LoadingSpinner } from '../ui/components/loading-spinner';
import {
  RankOptionCard,
  type RankSlot,
} from '../ui/components/rank-option-card';
import { AnimatedButton } from '../ui/components/animated-button';
import {
  fetchRandomQuad,
  sendSignal,
  type Person,
  type PersonQuad,
} from '../utilities/people-api';

type SlotMap = Record<string, RankSlot>;

const emptySlots = (items: Person[]): SlotMap => {
  const next: SlotMap = {};
  for (const person of items) {
    next[person.id] = null;
  }
  return next;
};

const quadKey = (quad: PersonQuad): string =>
  quad.items.map((person) => person.id).join(':');

const fireShown = (items: Person[]) =>
  Promise.all(items.map((person) => sendSignal(person.id, 'shown')));

/** Prefer higher-ranked over next — mirrors pairwise Prefer mapping. */
const firePreferPair = (winner: Person, loser: Person) =>
  Promise.all([
    sendSignal(winner.id, 'positive'),
    sendSignal(winner.id, 'trial'),
    sendSignal(loser.id, 'trial'),
  ]);

/**
 * Map a partial/full ranking to existing shown/positive/trial signals
 * (Plackett-Luce consecutive-pair bridge from ranked-choice-format-spec).
 */
const fireRanking = (ordered: Person[]) => {
  const steps: Promise<unknown>[] = [];
  for (let idx = 0; idx < ordered.length - 1; idx += 1) {
    steps.push(firePreferPair(ordered[idx], ordered[idx + 1]));
  }
  return Promise.all(steps);
};

const fireSkipAll = (items: Person[]) =>
  Promise.all(items.map((person) => sendSignal(person.id, 'trial')));

const rankedPeople = (items: Person[], slots: SlotMap): Person[] => {
  const withRanks = items
    .map((person) => {
      const slot = slots[person.id];
      if (typeof slot !== 'number') return null;
      return { person, rank: slot };
    })
    .filter((row): row is { person: Person; rank: number } => row !== null);
  withRanks.sort((a, b) => a.rank - b.rank);
  return withRanks.map((row) => row.person);
};

const nextRankValue = (slots: SlotMap): number => {
  let max = 0;
  for (const slot of Object.values(slots)) {
    if (typeof slot === 'number' && slot > max) max = slot;
  }
  return max + 1;
};

interface RankBodyProps {
  quad: PersonQuad | null;
  slots: SlotMap;
  loading: boolean;
  error: string | null;
  onTap: (id: string) => void;
  onDontKnow: (id: string) => void;
  onSubmit: () => void;
  onSkip: () => void;
  canSubmit: boolean;
}

const RankBody = ({
  quad,
  slots,
  loading,
  error,
  onTap,
  onDontKnow,
  onSubmit,
  onSkip,
  canSubmit,
}: RankBodyProps) => {
  if (loading && !quad) return <LoadingSpinner />;
  if (error) {
    return (
      <Text color="red.500" data-testid="ranking-error" textAlign="center">
        {error}
      </Text>
    );
  }
  if (!quad) {
    return (
      <Text color="gray.500" data-testid="ranking-empty" textAlign="center" fontSize="lg">
        <FormattedMessage id="ranking.emptyQuad" />
      </Text>
    );
  }

  return (
    <VStack gap={8} align="stretch">
      <Text textAlign="center" fontSize="lg" color="fg.muted">
        <FormattedMessage id="ranking.prompt" />
      </Text>
      <Text textAlign="center" fontSize="sm" color="fg.muted">
        <FormattedMessage id="ranking.hint" />
      </Text>
      <SimpleGrid
        columns={{ base: 2, md: 4 }}
        gap={4}
        data-testid="ranking-quad"
      >
        {quad.items.map((person, index) => (
          <RankOptionCard
            key={person.id}
            person={person}
            index={index}
            slot={slots[person.id] ?? null}
            disabled={loading}
            onTap={() => {
              onTap(person.id);
            }}
            onDontKnow={() => {
              onDontKnow(person.id);
            }}
          />
        ))}
      </SimpleGrid>
      <Flex gap={4} justify="center" wrap="wrap">
        <AnimatedButton
          colorPalette="green"
          size="lg"
          data-testid="rank-submit"
          disabled={loading || !canSubmit}
          onClick={onSubmit}
        >
          <FormattedMessage id="ranking.submit" />
        </AnimatedButton>
        <AnimatedButton
          variant="outline"
          size="lg"
          data-testid="rank-skip"
          disabled={loading}
          onClick={onSkip}
        >
          <FormattedMessage id="ranking.skip" />
        </AnimatedButton>
      </Flex>
    </VStack>
  );
};

/**
 * Ranked-choice 4-option preference loop at `/` (Ranked Choice Play UI).
 * Tap people in preferred order; Don't know removes an option; Submit needs ≥2 ranks.
 */
const RankVotingLoop = () => {
  const [quad, setQuad] = useState<PersonQuad | null>(null);
  const [slots, setSlots] = useState<SlotMap>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const shownFor = useRef<string | null>(null);

  const loadNext = useCallback(() => {
    fetchRandomQuad()
      .then((next) => {
        setQuad(next);
        setSlots(next ? emptySlots(next.items) : {});
        setError(null);
        setLoading(false);
      })
      .catch((caught: unknown) => {
        setError(caught instanceof Error ? caught.message : String(caught));
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    loadNext();
  }, [loadNext]);

  useEffect(() => {
    if (!quad) return;
    const key = quadKey(quad);
    if (shownFor.current === key) return;
    shownFor.current = key;
    void fireShown(quad.items).catch(() => {
      // Dropped `shown` must not break the loop.
    });
  }, [quad]);

  const ordered = useMemo(
    () => (quad ? rankedPeople(quad.items, slots) : []),
    [quad, slots]
  );
  const canSubmit = ordered.length >= 2;

  const runChoice = (work: Promise<unknown>) => {
    setLoading(true);
    work
      .then(() => {
        loadNext();
      })
      .catch((caught: unknown) => {
        setError(caught instanceof Error ? caught.message : String(caught));
        setLoading(false);
      });
  };

  const onTap = (id: string) => {
    setSlots((prev) => {
      const current = prev[id];
      if (current === 'unknown') return prev;
      if (typeof current === 'number') {
        const cleared = { ...prev, [id]: null as RankSlot };
        return cleared;
      }
      return { ...prev, [id]: nextRankValue(prev) };
    });
  };

  const onDontKnow = (id: string) => {
    setSlots((prev) => {
      const current = prev[id];
      if (current === 'unknown') {
        return { ...prev, [id]: null };
      }
      return { ...prev, [id]: 'unknown' };
    });
  };

  return (
    <PageLayout maxW="container.xl" py={12}>
      <PageMeta
        title="Recommendation Engine"
        description="Rank four people by how much you'd enjoy them."
      />
      <RankBody
        quad={quad}
        slots={slots}
        loading={loading}
        error={error}
        onTap={onTap}
        onDontKnow={onDontKnow}
        canSubmit={canSubmit}
        onSubmit={() => {
          if (!quad || !canSubmit) return;
          runChoice(fireRanking(ordered));
        }}
        onSkip={() => {
          if (!quad) return;
          runChoice(fireSkipAll(quad.items));
        }}
      />
    </PageLayout>
  );
};

export default RankVotingLoop;
