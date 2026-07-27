/**
 * Contract for GET /api/people/random-pair (Pairwise Preference Loop).
 * Does not seed the shared database.
 */

describe('GET /api/people/random-pair', () => {
  it('returns 404 JSON when fewer than two eligible people (or empty)', () => {
    // When the live DB already has ≥2 eligible, this case may not fire.
    // The client empty-state contract is covered in voting-loop.cy.ts via intercept.
    cy.request({ url: '/api/people/random-pair', failOnStatusCode: false }).then((response) => {
      if (response.status === 404) {
        expect(response.body).to.have.property('error');
        return;
      }
      expect(response.status).to.eq(200);
      expect(response.body).to.have.property('a');
      expect(response.body).to.have.property('b');
      expect(response.body.a.id).to.not.eq(response.body.b.id);
      expect(response.body.a.wikipedia_article_title).to.be.a('string');
      expect(response.body.b.wikipedia_article_title).to.be.a('string');
    });
  });
});
