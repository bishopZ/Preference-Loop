/**
 * Ranked-choice 4-option loop at `/` (Ranked Choice Play UI).
 * Uses cy.intercept — does not seed the shared Postgres pool.
 */

import { makePerson } from './people-fixtures';

const RENDER_TIMEOUT_MS = 3000;
const signalReply = {
  id: '11111111-1111-1111-1111-111111111111',
  shown_count: 1,
  trial_count: 0,
  positive_count: 0,
};

const people = [
  makePerson({
    id: '11111111-1111-1111-1111-111111111111',
    name: 'Ada Lovelace',
  }),
  makePerson({
    id: '22222222-2222-2222-2222-222222222222',
    name: 'Grace Hopper',
    wikipedia_article_title: 'Grace_Hopper',
    wikipedia_page_url: 'https://en.wikipedia.org/wiki/Grace_Hopper',
  }),
  makePerson({
    id: '33333333-3333-3333-3333-333333333333',
    name: 'Alan Turing',
    wikipedia_article_title: 'Alan_Turing',
    wikipedia_page_url: 'https://en.wikipedia.org/wiki/Alan_Turing',
  }),
  makePerson({
    id: '44444444-4444-4444-4444-444444444444',
    name: 'Katherine Johnson',
    wikipedia_article_title: 'Katherine_Johnson',
    wikipedia_page_url: 'https://en.wikipedia.org/wiki/Katherine_Johnson',
  }),
];

const interceptQuad = () => {
  cy.intercept('GET', '/api/people/random-quad', {
    statusCode: 200,
    body: { items: people },
  }).as('randomQuad');
  cy.intercept('POST', '/api/people/signal', { statusCode: 200, body: signalReply }).as(
    'signal'
  );
};

describe('Ranked-choice loop at /', () => {
  it('renders four person cards at / without login', () => {
    interceptQuad();
    cy.visit('/');
    cy.wait('@randomQuad');
    cy.get('[data-testid="ranking-quad"]', { timeout: RENDER_TIMEOUT_MS }).should(
      'be.visible'
    );
    cy.get('[data-testid="person-name"]').should('have.length', 4);
    cy.contains('[data-testid="person-name"]', 'Ada Lovelace');
    cy.contains('[data-testid="person-name"]', 'Katherine Johnson');
  });

  it('fires `shown` for all four on render', () => {
    interceptQuad();
    cy.visit('/');
    for (let i = 0; i < 4; i += 1) {
      cy.wait('@signal').its('request.body.event').should('eq', 'shown');
    }
  });

  it('tap-to-order enables submit at ≥2 ranks and sends pairwise bridge signals', () => {
    interceptQuad();
    cy.visit('/');
    for (let i = 0; i < 4; i += 1) {
      cy.wait('@signal');
    }

    cy.get('[data-testid="rank-submit"]').should('be.disabled');
    cy.get('[data-testid="rank-tap-0"]').click();
    cy.get('[data-testid="rank-badge-0"]').should('contain', '1');
    cy.get('[data-testid="rank-submit"]').should('be.disabled');
    cy.get('[data-testid="rank-tap-1"]').click();
    cy.get('[data-testid="rank-badge-1"]').should('contain', '2');
    cy.get('[data-testid="rank-submit"]').should('not.be.disabled');
    cy.get('[data-testid="rank-submit"]').click();

    // One consecutive prefer: positive on #1 + trial on both = 3 signals
    const events: Array<{ id: string; event: string }> = [];
    cy.wait('@signal').then((i) => {
      events.push(i.request.body as { id: string; event: string });
    });
    cy.wait('@signal').then((i) => {
      events.push(i.request.body as { id: string; event: string });
    });
    cy.wait('@signal').then((i) => {
      events.push(i.request.body as { id: string; event: string });
      const positives = events.filter((e) => e.event === 'positive');
      expect(positives).to.have.length(1);
      expect(positives[0].id).to.eq(people[0].id);
    });
  });

  it('skip fires trial on all four', () => {
    interceptQuad();
    cy.visit('/');
    for (let i = 0; i < 4; i += 1) {
      cy.wait('@signal');
    }
    cy.get('[data-testid="rank-skip"]').click();

    const events: Array<{ id: string; event: string }> = [];
    for (let i = 0; i < 4; i += 1) {
      cy.wait('@signal').then((interception) => {
        events.push(interception.request.body as { id: string; event: string });
        if (events.length === 4) {
          expect(events.every((e) => e.event === 'trial')).to.eq(true);
        }
      });
    }
  });

  it('renders empty state when fewer than four eligible', () => {
    cy.intercept('GET', '/api/people/random-quad', {
      statusCode: 404,
      body: { error: 'Need at least four eligible people' },
    }).as('randomQuad');

    cy.visit('/');
    cy.wait('@randomQuad');
    cy.get('[data-testid="ranking-empty"]').should('be.visible');
    cy.get('[data-testid="ranking-quad"]').should('not.exist');
  });
});
