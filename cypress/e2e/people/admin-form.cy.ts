/**
 * Admin person form UI (F-04, F-14).
 * Stubs admin people API — does not seed the shared Postgres database.
 */

import {
  makePerson,
  login,
  withCsrfToken,
} from './people-fixtures';

const EDIT_ID = '33333333-3333-3333-3333-333333333333';

describe('Admin person form (F-04, F-14)', () => {
  it('redirects unauthenticated visitors to login', () => {
    cy.clearCookies();
    cy.visit('/admin/people/new');
    cy.location('pathname').should('eq', '/login');
  });

  it('shows inline validation errors and does not submit', () => {
    cy.intercept('GET', '/api/admin/people', { statusCode: 200, body: { people: [] } }).as('list');
    cy.intercept('POST', '/api/admin/people', {
      statusCode: 500,
      body: { error: 'create must not run when validation fails' },
    }).as('create');

    withCsrfToken((csrfToken) => {
      login(csrfToken);
      cy.visit('/admin/people/new');
      cy.wait('@list');
      cy.get('[data-testid="person-wikiUrl-input"]').type('not-a-url');
      cy.get('[data-testid="person-form-submit"]').click();
      cy.get('[data-testid="person-name-error"]').should('be.visible');
      cy.get('[data-testid="person-wikiUrl-error"]').should('be.visible');
      cy.location('pathname').should('eq', '/admin/people/new');
      cy.get('@create.all').should('have.length', 0);
    });
  });

  it('creates a person and redirects to the admin list', () => {
    const name = 'Fixture Form Create';
    const created = makePerson({
      id: '44444444-4444-4444-4444-444444444444',
      name,
      wikipedia_article_title: `${name} (title)`,
    });
    let listPeople: typeof created[] = [];

    cy.intercept('GET', '/api/admin/people', (req) => {
      req.reply({ statusCode: 200, body: { people: listPeople } });
    }).as('list');
    cy.intercept('POST', '/api/admin/people', (req) => {
      listPeople = [created];
      req.reply({ statusCode: 201, body: created });
    }).as('create');

    withCsrfToken((csrfToken) => {
      login(csrfToken);
      cy.visit('/admin/people/new');
      cy.wait('@list');
      cy.get('[data-testid="person-name-input"]').type(name);
      cy.get('[data-testid="person-wikiTitle-input"]').type(`${name} (title)`);
      cy.get('[data-testid="person-form-submit"]').click();
      cy.wait('@create').its('request.body').should('deep.include', {
        name,
        wikipedia_article_title: `${name} (title)`,
      });
      cy.location('pathname').should('eq', '/admin/people');
      cy.wait('@list');
      cy.contains('[data-testid="person-row-name"]', name).should('exist');
    });
  });

  it('edits a person with pre-populated fields including IMDb ID and slug', () => {
    const existing = makePerson({
      id: EDIT_ID,
      name: 'Fixture Form Edit',
      imdb_name_id: 'nm1234567',
      slug: 'fixture-form-edit',
      wikipedia_article_title: null,
      wikipedia_page_url: null,
      wikipedia_image_url: null,
    });
    const updatedName = 'Fixture Form Edit Updated';
    const updatedImdb = 'nm1234567x';
    const updatedSlug = 'fixture-form-edit-updated';
    const updated = {
      ...existing,
      name: updatedName,
      imdb_name_id: updatedImdb,
      slug: updatedSlug,
    };
    let listPeople = [existing];

    cy.intercept('GET', '/api/admin/people', (req) => {
      req.reply({ statusCode: 200, body: { people: listPeople } });
    }).as('list');
    cy.intercept('PUT', `/api/admin/people/${EDIT_ID}`, (req) => {
      listPeople = [updated];
      req.reply({ statusCode: 200, body: updated });
    }).as('update');

    withCsrfToken((csrfToken) => {
      login(csrfToken);
      cy.visit(`/admin/people/${EDIT_ID}/edit`);
      cy.wait('@list');
      cy.get('[data-testid="person-name-input"]').should('have.value', existing.name);
      cy.get('[data-testid="person-imdbNameId-input"]').should('have.value', existing.imdb_name_id);
      cy.get('[data-testid="person-slug-input"]').should('have.value', existing.slug);
      cy.get('[data-testid="person-name-input"]').clear();
      cy.get('[data-testid="person-name-input"]').type(updatedName);
      cy.get('[data-testid="person-imdbNameId-input"]').clear();
      cy.get('[data-testid="person-imdbNameId-input"]').type(updatedImdb);
      cy.get('[data-testid="person-slug-input"]').clear();
      cy.get('[data-testid="person-slug-input"]').type(updatedSlug);
      cy.get('[data-testid="person-form-submit"]').click();
      cy.wait('@update').its('request.body').should('deep.include', {
        name: updatedName,
        imdb_name_id: updatedImdb,
        slug: updatedSlug,
      });
      cy.location('pathname').should('eq', '/admin/people');
      cy.wait('@list');
      cy.contains('[data-testid="person-row-name"]', updatedName).should('exist');
    });
  });
});
