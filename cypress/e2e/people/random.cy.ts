/**
 * Random eligible person API (AC-08).
 *
 * Does not seed the shared database. Eligibility exclusion of null
 * wikipedia_article_title is enforced by SQL in getRandomPerson; empty
 * pool → 404 is covered by voting-loop.cy.ts intercepts. This spec only
 * asserts the live invariant: when random returns 200, the person is
 * eligible.
 */

interface PersonRow {
  id: string;
  name: string;
  wikipedia_article_title: string | null;
}

describe('Random eligible person API', () => {
  it('returns 404 or an eligible person without seeding (AC-08)', () => {
    cy.request({ url: '/api/people/random', failOnStatusCode: false }).then((response) => {
      if (response.status === 404) {
        expect(response.body).to.have.property('error');
        return;
      }
      expect(response.status).to.eq(200);
      const person = response.body as PersonRow;
      expect(person.wikipedia_article_title, 'returned person is eligible').to.be.a('string');
      expect(person.wikipedia_article_title).to.have.length.greaterThan(0);
    });
  });
});
