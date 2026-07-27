import { Box, Heading, Image, Text, VStack } from '@chakra-ui/react';
import { FormattedMessage } from 'react-intl';
import { AnimatedButton } from './animated-button';
import { Link } from './link';
import { type Person } from '../../utilities/people-api';

interface VotingCardProps {
  person: Person;
  /** Which side of the pair this card is (for test ids). */
  side: 'a' | 'b';
  disabled?: boolean;
  onPrefer: () => void;
}

/**
 * One person in the pairwise loop: optional Wikipedia image, name,
 * outbound Wikipedia link, and a Prefer control for this side.
 */
export const VotingCard = ({
  person,
  side,
  disabled = false,
  onPrefer,
}: VotingCardProps) => (
  <Box
    data-testid={`voting-card-${side}`}
    borderWidth="1px"
    borderRadius="xl"
    overflow="hidden"
    boxShadow="md"
    maxW="420px"
    w="full"
    mx="auto"
  >
    {person.wikipedia_image_url && (
      <Image
        src={person.wikipedia_image_url}
        alt={person.name}
        w="full"
        maxH="320px"
        objectFit="cover"
        data-testid={`person-image-${side}`}
      />
    )}
    <VStack gap={5} align="stretch" p={6}>
      <Heading as="h2" size="xl" textAlign="center" data-testid="person-name">
        {person.name}
      </Heading>

      {person.wikipedia_page_url && (
        <Text textAlign="center" fontSize="sm">
          <Link to={person.wikipedia_page_url} isExternal>
            <FormattedMessage id="voting.wikiLink" />
          </Link>
        </Text>
      )}

      <AnimatedButton
        colorPalette="green"
        size="lg"
        width="full"
        data-testid={`vote-prefer-${side}`}
        disabled={disabled}
        onClick={onPrefer}
      >
        <FormattedMessage id="voting.prefer" />
      </AnimatedButton>
    </VStack>
  </Box>
);
