/**
 * Contract for GET /api/people/random-quad (Ranked Choice Play UI).
 */

describe('GET /api/people/random-quad', () => {
  it('returns four distinct eligible people or 404', () => {
    cy.request({ url: '/api/people/random-quad', failOnStatusCode: false }).then((response) => {
      if (response.status === 404) {
        expect(response.body).to.have.property('error');
        return;
      }
      expect(response.status).to.eq(200);
      expect(response.body.items).to.have.length(4);
      const ids = response.body.items.map((p: { id: string }) => p.id);
      expect(new Set(ids).size).to.eq(4);
    });
  });
});
