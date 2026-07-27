/**
 * Auth-aware header nav (F-10, AC-10).
 * Stubs the admin list so authenticated visits do not depend on live data.
 */

import { login, withCsrfToken } from './people-fixtures';

describe('Auth-aware header nav (F-10, AC-10)', () => {
  it('shows no admin links on public pages when unauthenticated', () => {
    cy.clearCookies();
    cy.intercept('GET', '/api/people/random-quad', {
      statusCode: 404,
      body: { error: 'Need at least four eligible people' },
    });
    cy.visit('/');
    cy.get('header').should('be.visible');
    cy.get('header').contains('People').should('not.exist');
    cy.get('header').contains('a', 'Login').should('be.visible');
    cy.get('header').contains('/admin').should('not.exist');
  });

  it('blocks admin pages when unauthenticated (no admin nav reachable)', () => {
    cy.clearCookies();
    cy.visit('/admin/people');
    cy.location('pathname').should('eq', '/login');
  });

  it('shows People and Logout links on admin pages when authenticated', () => {
    cy.intercept('GET', '/api/admin/people', { statusCode: 200, body: { people: [] } }).as('list');

    withCsrfToken((csrfToken) => {
      login(csrfToken);
      cy.visit('/admin/people');
      cy.wait('@list');
      cy.get('header').contains('a', 'People').should('be.visible');
      cy.get('header').contains('a', 'Logout').should('be.visible');
      cy.get('header').contains('a', 'Product').should('not.exist');
    });
  });
});
