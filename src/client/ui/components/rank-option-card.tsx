import { Box, Heading, Image, Text, VStack } from '@chakra-ui/react';
import { FormattedMessage } from 'react-intl';
import { AnimatedButton } from './animated-button';
import { Link } from './link';
import { type Person } from '../../utilities/people-api';

export type RankSlot = number | null | 'unknown';

interface RankOptionCardProps {
  person: Person;
  /** Stable index 0–3 for test ids. */
  index: number;
  /** 1–4 when ranked, null when unset, 'unknown' when Don't know. */
  slot: RankSlot;
  disabled?: boolean;
  onTap: () => void;
  onDontKnow: () => void;
}

/**
 * One option in the ranked-choice 4-up grid. Tap assigns the next rank;
 * "Don't know" removes the person from the ranking.
 */
export const RankOptionCard = ({
  person,
  index,
  slot,
  disabled = false,
  onTap,
  onDontKnow,
}: RankOptionCardProps) => {
  const isUnknown = slot === 'unknown';
  const rankNumber = typeof slot === 'number' ? slot : null;
  const ranked = rankNumber !== null;
  const tapDisabled = disabled || isUnknown;

  const handleActivate = () => {
    if (tapDisabled) return;
    onTap();
  };

  return (
    <Box
      data-testid={`rank-card-${String(index)}`}
      borderWidth="2px"
      borderColor={ranked ? 'green.500' : 'border'}
      borderRadius="xl"
      overflow="hidden"
      boxShadow="md"
      w="full"
      opacity={isUnknown ? 0.45 : 1}
      position="relative"
    >
      {ranked && (
        <Box
          position="absolute"
          top={3}
          left={3}
          zIndex={1}
          bg="green.500"
          color="white"
          fontWeight="bold"
          borderRadius="full"
          w={10}
          h={10}
          display="flex"
          alignItems="center"
          justifyContent="center"
          data-testid={`rank-badge-${String(index)}`}
        >
          {rankNumber}
        </Box>
      )}

      <Box
        role="button"
        tabIndex={tapDisabled ? -1 : 0}
        aria-disabled={tapDisabled}
        w="full"
        textAlign="start"
        cursor={tapDisabled ? 'default' : 'pointer'}
        onClick={handleActivate}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            handleActivate();
          }
        }}
        data-testid={`rank-tap-${String(index)}`}
      >
        {person.wikipedia_image_url && (
          <Image
            src={person.wikipedia_image_url}
            alt={person.name}
            w="full"
            maxH="220px"
            objectFit="cover"
            data-testid={`person-image-${String(index)}`}
          />
        )}
        <VStack gap={2} align="stretch" p={4} pb={2}>
          <Heading as="h2" size="md" textAlign="center" data-testid="person-name">
            {person.name}
          </Heading>
          {person.wikipedia_page_url && (
            <Text
              textAlign="center"
              fontSize="sm"
              onClick={(event) => {
                event.stopPropagation();
              }}
            >
              <Link to={person.wikipedia_page_url} isExternal>
                <FormattedMessage id="voting.wikiLink" />
              </Link>
            </Text>
          )}
        </VStack>
      </Box>

      <Box px={4} pb={4}>
        <AnimatedButton
          variant="outline"
          size="sm"
          width="full"
          data-testid={`rank-dont-know-${String(index)}`}
          disabled={disabled}
          onClick={onDontKnow}
        >
          <FormattedMessage
            id={isUnknown ? 'ranking.knowAgain' : 'ranking.dontKnow'}
          />
        </AnimatedButton>
      </Box>
    </Box>
  );
};
