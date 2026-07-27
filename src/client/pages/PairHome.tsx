import { useCallback, useEffect, useRef, useState } from 'react';
import { Flex, Text, VStack } from '@chakra-ui/react';
import { FormattedMessage } from 'react-intl';
import { PageLayout } from '../ui/layout/page-layout';
import { PageMeta } from '../ui/components/page-meta';
import { LoadingSpinner } from '../ui/components/loading-spinner';
import { VotingCard } from '../ui/components/voting-card';
import { AnimatedButton } from '../ui/components/animated-button';
import {
  fetchRandomPair,
  sendSignal,
  type PersonPair,
} from '../utilities/people-api';

const pairKey = (pair: PersonPair): string => `${pair.a.id}:${pair.b.id}`;

const fireShown = (pair: PersonPair) =>
  Promise.all([sendSignal(pair.a.id, 'shown'), sendSignal(pair.b.id, 'shown')]);

const firePrefer = (pair: PersonPair, winner: 'a' | 'b') => {
  const chosen = winner === 'a' ? pair.a : pair.b;
  return Promise.all([
    sendSignal(chosen.id, 'positive'),
    sendSignal(pair.a.id, 'trial'),
    sendSignal(pair.b.id, 'trial'),
  ]);
};

const fireSkip = (pair: PersonPair) =>
  Promise.all([sendSignal(pair.a.id, 'trial'), sendSignal(pair.b.id, 'trial')]);

interface PairBodyProps {
  pair: PersonPair | null;
  loading: boolean;
  error: string | null;
  onPrefer: (side: 'a' | 'b') => void;
  onSkip: () => void;
}

const PairBody = ({ pair, loading, error, onPrefer, onSkip }: PairBodyProps) => {
  if (loading && !pair) return <LoadingSpinner />;
  if (error) {
    return (
      <Text color="red.500" data-testid="voting-error" textAlign="center">
        {error}
      </Text>
    );
  }
  if (!pair) {
    return (
      <Text color="gray.500" data-testid="voting-empty" textAlign="center" fontSize="lg">
        <FormattedMessage id="voting.emptyPair" />
      </Text>
    );
  }
  return (
    <VStack gap={8} align="stretch">
      <Text textAlign="center" fontSize="lg" color="fg.muted">
        <FormattedMessage id="voting.prompt" />
      </Text>
      <Flex
        gap={6}
        direction={{ base: 'column', md: 'row' }}
        align="stretch"
        justify="center"
        data-testid="voting-pair"
      >
        <VotingCard
          person={pair.a}
          side="a"
          disabled={loading}
          onPrefer={() => {
            onPrefer('a');
          }}
        />
        <VotingCard
          person={pair.b}
          side="b"
          disabled={loading}
          onPrefer={() => {
            onPrefer('b');
          }}
        />
      </Flex>
      <AnimatedButton
        variant="outline"
        size="lg"
        alignSelf="center"
        data-testid="vote-skip"
        disabled={loading}
        onClick={onSkip}
      >
        <FormattedMessage id="voting.skip" />
      </AnimatedButton>
    </VStack>
  );
};

/**
 * Pairwise preference loop at `/pair` (legacy Tier-3 surface).
 */
const PairVotingLoop = () => {
  const [pair, setPair] = useState<PersonPair | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const shownFor = useRef<string | null>(null);

  const loadNext = useCallback(() => {
    fetchRandomPair()
      .then((next) => {
        setPair(next);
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
    if (!pair) return;
    const key = pairKey(pair);
    if (shownFor.current === key) return;
    shownFor.current = key;
    void fireShown(pair).catch(() => {
      // Dropped `shown` must not break the loop.
    });
  }, [pair]);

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

  return (
    <PageLayout maxW="container.lg" py={12}>
      <PageMeta
        title="Pairwise — Recommendation Engine"
        description="Compare two people and pick who you prefer, or skip."
      />
      <PairBody
        pair={pair}
        loading={loading}
        error={error}
        onPrefer={(side) => {
          if (!pair) return;
          runChoice(firePrefer(pair, side));
        }}
        onSkip={() => {
          if (!pair) return;
          runChoice(fireSkip(pair));
        }}
      />
    </PageLayout>
  );
};

export default PairVotingLoop;
