import type { Request, Response } from 'express';
import { query } from '../db';

const PERSON_COLUMNS = `
  id,
  name,
  imdb_name_id,
  slug,
  wikipedia_article_title,
  wikipedia_page_url,
  wikipedia_image_url,
  shown_count,
  trial_count,
  positive_count,
  last_updated
`;

/**
 * GET /api/people/random
 *
 * Returns one eligible person (wikipedia_article_title IS NOT NULL),
 * fairness-weighted toward lower shown_count. 404 when empty. Public.
 */
export const getRandomPerson = async (_req: Request, res: Response): Promise<void> => {
  try {
    const sql = `
      SELECT ${PERSON_COLUMNS}
      FROM entities
      WHERE entity_type = 'person'
        AND wikipedia_article_title IS NOT NULL
      ORDER BY (1.0 / (shown_count + 1)) * random() DESC
      LIMIT 1
    `;
    const result = await query(sql);
    if (result.rowCount === 0) {
      res.status(404).json({ error: 'No eligible people yet' });
      return;
    }
    res.json(result.rows[0]);
  } catch (error) {
    console.error('getRandomPerson error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * GET /api/people/random-pair
 *
 * Returns two distinct eligible people as `{ a, b }`. 404 when fewer than
 * two eligible people exist. Public.
 */
export const getRandomPair = async (_req: Request, res: Response): Promise<void> => {
  try {
    const sql = `
      SELECT ${PERSON_COLUMNS}
      FROM entities
      WHERE entity_type = 'person'
        AND wikipedia_article_title IS NOT NULL
      ORDER BY (1.0 / (shown_count + 1)) * random() DESC
      LIMIT 2
    `;
    const result = await query(sql);
    if (result.rowCount === null || result.rowCount < 2) {
      res.status(404).json({ error: 'Need at least two eligible people' });
      return;
    }
    res.json({ a: result.rows[0], b: result.rows[1] });
  } catch (error) {
    console.error('getRandomPair error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * GET /api/people/random-quad
 *
 * Returns four distinct eligible people as `{ items: Person[4] }`.
 * 404 when fewer than four eligible people exist. Public.
 */
export const getRandomQuad = async (_req: Request, res: Response): Promise<void> => {
  try {
    const sql = `
      SELECT ${PERSON_COLUMNS}
      FROM entities
      WHERE entity_type = 'person'
        AND wikipedia_article_title IS NOT NULL
      ORDER BY (1.0 / (shown_count + 1)) * random() DESC
      LIMIT 4
    `;
    const result = await query(sql);
    if (result.rowCount === null || result.rowCount < 4) {
      res.status(404).json({ error: 'Need at least four eligible people' });
      return;
    }
    res.json({ items: result.rows });
  } catch (error) {
    console.error('getRandomQuad error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};
