/**
 * Admin people CRUD API contract (AC-01–AC-03, NFR-04).
 *
 * These specs hit the real API (server status codes cannot be asserted via
 * UI stubs alone). Every write uses a `Cypress CRUD` name prefix and
 * `afterEach` deletes any leftovers so the shared voting pool is never
 * polluted.
 */

import { login, withCsrfToken } from './people-fixtures';

const MISSING_UUID = '00000000-0000-0000-0000-000000000000';
const CRUD_NAME_PREFIX = 'Cypress CRUD';

interface PersonRow {
  id: string;
  name: string;
}

const deleteById = (csrfToken: string, id: string) => {
  cy.request({
    method: 'DELETE',
    url: `/api/admin/people/${id}`,
    headers: { 'x-csrf-token': csrfToken },
    failOnStatusCode: false,
  });
};

/** Safety net: remove any leftover rows from this suite's name prefix. */
const purgeCrudFixtures = (csrfToken: string) => {
  cy.request<{ people: PersonRow[] }>('/api/admin/people').then((response) => {
    response.body.people
      .filter((row) => row.name.startsWith(CRUD_NAME_PREFIX))
      .forEach((row) => { deleteById(csrfToken, row.id); });
  });
};

describe('Admin people CRUD API', () => {
  describe('unauthenticated', () => {
    beforeEach(() => {
      // Keep the CSRF cookie; clear only the auth token so the
      // request reaches the auth middleware (401), not CSRF (403).
      cy.clearCookie('token');
    });

    it('returns 401 for create', () => {
      withCsrfToken((csrfToken) => {
        cy.request({
          method: 'POST',
          url: '/api/admin/people',
          headers: { 'x-csrf-token': csrfToken },
          body: { name: 'Unauthorized Person' },
          failOnStatusCode: false,
        }).its('status').should('eq', 401);
      });
    });

    it('returns 401 for update', () => {
      withCsrfToken((csrfToken) => {
        cy.request({
          method: 'PUT',
          url: `/api/admin/people/${MISSING_UUID}`,
          headers: { 'x-csrf-token': csrfToken },
          body: { name: 'Unauthorized Person' },
          failOnStatusCode: false,
        }).its('status').should('eq', 401);
      });
    });

    it('returns 401 for delete', () => {
      withCsrfToken((csrfToken) => {
        cy.request({
          method: 'DELETE',
          url: `/api/admin/people/${MISSING_UUID}`,
          headers: { 'x-csrf-token': csrfToken },
          failOnStatusCode: false,
        }).its('status').should('eq', 401);
      });
    });
  });

  describe('authenticated', () => {
    afterEach(() => {
      withCsrfToken((csrfToken) => {
        login(csrfToken);
        purgeCrudFixtures(csrfToken);
      });
    });

    it('creates, updates, and deletes a person end-to-end', () => {
      const name = `${CRUD_NAME_PREFIX} ${String(Date.now())}`;
      const updatedName = `${name} Updated`;

      withCsrfToken((csrfToken) => {
        login(csrfToken);

        cy.request({
          method: 'POST',
          url: '/api/admin/people',
          headers: { 'x-csrf-token': csrfToken },
          body: { name },
        }).then((createResponse) => {
          expect(createResponse.status).to.eq(201);
          expect(createResponse.body).to.have.property('id');
          expect(createResponse.body.name).to.eq(name);

          const personId = (createResponse.body as PersonRow).id;

          cy.request({
            method: 'PUT',
            url: `/api/admin/people/${personId}`,
            headers: { 'x-csrf-token': csrfToken },
            body: { name: updatedName },
          }).then((updateResponse) => {
            expect(updateResponse.status).to.eq(200);
            expect(updateResponse.body.name).to.eq(updatedName);
          });

          cy.request({
            method: 'DELETE',
            url: `/api/admin/people/${personId}`,
            headers: { 'x-csrf-token': csrfToken },
          }).then((deleteResponse) => {
            expect(deleteResponse.status).to.eq(204);
          });

          cy.request('/api/admin/people').then((listResponse) => {
            const people = (listResponse.body as { people: PersonRow[] }).people;
            const ids = people.map((person) => person.id);
            expect(ids).to.not.include(personId);
          });
        });
      });
    });

    it('rejects create without a name', () => {
      withCsrfToken((csrfToken) => {
        login(csrfToken);
        cy.request({
          method: 'POST',
          url: '/api/admin/people',
          headers: { 'x-csrf-token': csrfToken },
          body: {},
          failOnStatusCode: false,
        }).its('status').should('eq', 400);
      });
    });

    it('returns 404 for update and delete of a missing person', () => {
      withCsrfToken((csrfToken) => {
        login(csrfToken);
        cy.request({
          method: 'PUT',
          url: `/api/admin/people/${MISSING_UUID}`,
          headers: { 'x-csrf-token': csrfToken },
          body: { name: 'Ghost' },
          failOnStatusCode: false,
        }).its('status').should('eq', 404);

        cy.request({
          method: 'DELETE',
          url: `/api/admin/people/${MISSING_UUID}`,
          headers: { 'x-csrf-token': csrfToken },
          failOnStatusCode: false,
        }).its('status').should('eq', 404);
      });
    });
  });
});
