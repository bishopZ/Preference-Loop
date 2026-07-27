/**
 * Pairwise preference loop at `/pair` (Pairwise Preference Loop).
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

const personA = makePerson({
  id: '11111111-1111-1111-1111-111111111111',
  name: 'Ada Lovelace',
});
const personB = makePerson({
  id: '33333333-3333-3333-3333-333333333333',
  name: 'Alan Turing',
  wikipedia_article_title: 'Alan_Turing',
  wikipedia_page_url: 'https://en.wikipedia.org/wiki/Alan_Turing',
});

const interceptPair = () => {
  cy.intercept('GET', '/api/people/random-pair', {
    statusCode: 200,
    body: { a: personA, b: personB },
  }).as('randomPair');
  cy.intercept('POST', '/api/people/signal', { statusCode: 200, body: signalReply }).as(
    'signal'
  );
};

describe('Pairwise voting loop at /pair', () => {
  it('renders two person cards at /pair without login within 3s (AC-01)', () => {
    interceptPair();
    cy.visit('/pair');
    cy.wait('@randomPair');
    cy.get('[data-testid="person-name"]', { timeout: RENDER_TIMEOUT_MS }).should(
      'have.length',
      2
    );
    cy.contains('[data-testid="person-name"]', 'Ada Lovelace');
    cy.contains('[data-testid="person-name"]', 'Alan Turing');
  });

  it('fires `shown` for both people on render (F-03)', () => {
    interceptPair();
    cy.visit('/pair');
    cy.wait('@signal').its('request.body').should('deep.include', {
      id: personA.id,
      event: 'shown',
    });
    cy.wait('@signal').its('request.body').should('deep.include', {
      id: personB.id,
      event: 'shown',
    });
  });

  it('prefer A fires positive on A and trial on both (AC-02)', () => {
    interceptPair();
    cy.visit('/pair');
    cy.wait('@signal');
    cy.wait('@signal');
    cy.get('[data-testid="vote-prefer-a"]').click();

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
      const trials = events.filter((e) => e.event === 'trial');
      expect(positives).to.have.length(1);
      expect(positives[0].id).to.eq(personA.id);
      expect(trials).to.have.length(2);
      expect(trials.map((t) => t.id).sort()).to.deep.eq(
        [personA.id, personB.id].sort()
      );
    });
  });

  it('skip fires trial on both and no positive (AC-03)', () => {
    interceptPair();
    cy.visit('/pair');
    cy.wait('@signal');
    cy.wait('@signal');
    cy.get('[data-testid="vote-skip"]').click();

    const events: Array<{ id: string; event: string }> = [];
    cy.wait('@signal').then((i) => {
      events.push(i.request.body as { id: string; event: string });
    });
    cy.wait('@signal').then((i) => {
      events.push(i.request.body as { id: string; event: string });
      expect(events.every((e) => e.event === 'trial')).to.eq(true);
      expect(events.map((e) => e.id).sort()).to.deep.eq(
        [personA.id, personB.id].sort()
      );
    });
  });

  it('renders empty state when fewer than two eligible (AC-04 / F-07)', () => {
    cy.intercept('GET', '/api/people/random-pair', {
      statusCode: 404,
      body: { error: 'Need at least two eligible people' },
    }).as('randomPair');

    cy.visit('/pair');
    cy.wait('@randomPair');
    cy.get('[data-testid="voting-empty"]').should('be.visible');
    cy.get('[data-testid="voting-card-a"]').should('not.exist');
    cy.get('[data-testid="voting-error"]').should('not.exist');
  });
});
