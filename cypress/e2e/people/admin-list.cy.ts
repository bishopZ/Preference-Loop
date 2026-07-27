/**
 * People admin list UI (F-05, F-13).
 * Stubs admin people API — does not seed the shared Postgres database.
 */

import {
  eligibleFixture,
  ineligibleFixture,
  login,
  withCsrfToken,
} from './people-fixtures';

describe('People admin list (F-05, F-13)', () => {
  it('redirects unauthenticated visitors to login', () => {
    cy.clearCookies();
    cy.visit('/admin/people');
    cy.location('pathname').should('eq', '/login');
  });

  it('renders rows, filters by eligibility, and deletes with confirmation', () => {
    const people = [eligibleFixture, ineligibleFixture];

    cy.intercept('GET', '/api/admin/people', { statusCode: 200, body: { people } }).as('list');
    cy.intercept('DELETE', `/api/admin/people/${ineligibleFixture.id}`, {
      statusCode: 204,
      body: '',
    }).as('delete');

    withCsrfToken((csrfToken) => {
      login(csrfToken);
      cy.visit('/admin/people');
      cy.wait('@list');
      cy.get('[data-testid="people-table"]').should('be.visible');
      cy.contains('[data-testid="person-row-name"]', eligibleFixture.name).should('exist');
      cy.contains('[data-testid="person-row-name"]', ineligibleFixture.name).should('exist');

      // F-13: eligibility filter
      cy.get('[data-testid="filter-eligible"]').click();
      cy.contains('[data-testid="person-row-name"]', eligibleFixture.name).should('exist');
      cy.contains('[data-testid="person-row-name"]', ineligibleFixture.name).should('not.exist');

      cy.get('[data-testid="filter-ineligible"]').click();
      cy.contains('[data-testid="person-row-name"]', eligibleFixture.name).should('not.exist');
      cy.contains('[data-testid="person-row-name"]', ineligibleFixture.name).should('exist');

      cy.get('[data-testid="filter-all"]').click();

      // Delete flow with inline confirmation (client removes row after stubbed 204)
      cy.contains('[data-testid="person-row"]', ineligibleFixture.name)
        .find('[data-testid="person-delete"]').click();
      cy.contains('[data-testid="person-row"]', ineligibleFixture.name)
        .find('[data-testid="person-delete-confirm"]').click();
      cy.wait('@delete');
      cy.contains('[data-testid="person-row-name"]', ineligibleFixture.name).should('not.exist');
    });
  });
});
