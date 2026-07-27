/**
 * Shared fixtures for people E2E specs.
 *
 * UI specs must stub `/api/admin/people*` and `/api/people/*` with these
 * fixtures (or local variants). Do not POST seed rows into the shared
 * Postgres database — that pollutes the voting pool for local demos.
 */

export interface PersonFixture {
  id: string;
  name: string;
  imdb_name_id: string | null;
  slug: string | null;
  wikipedia_article_title: string | null;
  wikipedia_page_url: string | null;
  wikipedia_image_url: string | null;
  shown_count: number;
  trial_count: number;
  positive_count: number;
  last_updated: string;
}

export const FIXTURE_ELIGIBLE_ID = '11111111-1111-1111-1111-111111111111';
export const FIXTURE_INELIGIBLE_ID = '22222222-2222-2222-2222-222222222222';

export const makePerson = (overrides: Partial<PersonFixture> = {}): PersonFixture => ({
  id: FIXTURE_ELIGIBLE_ID,
  name: 'Ada Lovelace',
  imdb_name_id: null,
  slug: null,
  wikipedia_article_title: 'Ada_Lovelace',
  wikipedia_page_url: 'https://en.wikipedia.org/wiki/Ada_Lovelace',
  wikipedia_image_url: null,
  shown_count: 0,
  trial_count: 0,
  positive_count: 0,
  last_updated: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

export const eligibleFixture = makePerson({
  id: FIXTURE_ELIGIBLE_ID,
  name: 'Fixture Eligible',
  wikipedia_article_title: 'Fixture_Eligible',
});

export const ineligibleFixture = makePerson({
  id: FIXTURE_INELIGIBLE_ID,
  name: 'Fixture Ineligible',
  wikipedia_article_title: null,
  wikipedia_page_url: null,
  wikipedia_image_url: null,
});

const DEFAULT_USERNAME = 'test';
const DEFAULT_PASSWORD = 'test';

export const getLoginCredentials = () => {
  const username = Cypress.env('TEST_USERNAME');
  const password = Cypress.env('TEST_PASSWORD');

  return {
    username: typeof username === 'string' ? username : DEFAULT_USERNAME,
    password: typeof password === 'string' ? password : DEFAULT_PASSWORD,
  };
};

/** Visits any page to receive the double-submit CSRF cookie, then yields it. */
export const withCsrfToken = (fn: (csrfToken: string) => void) => {
  cy.request('/');
  cy.getCookie('csrf-token').then((cookie) => {
    expect(cookie, 'csrf-token cookie').to.not.be.null;
    fn(cookie?.value ?? '');
  });
};

export const login = (csrfToken: string) => {
  const { username, password } = getLoginCredentials();
  cy.request({
    method: 'POST',
    url: '/api/session',
    headers: { 'x-csrf-token': csrfToken },
    body: { username, password },
  });
};
