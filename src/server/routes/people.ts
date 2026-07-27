import { Router } from 'express';
import { PEOPLE_PATHS } from '../config/constants';
import {
  postSignal,
  getPeopleAdmin,
  createPerson,
  updatePerson,
  deletePerson,
} from '../controllers/people';
import {
  getRandomPerson,
  getRandomPair,
  getRandomQuad,
} from '../controllers/people-random';
import { signalRateLimiter } from '../middleware/people-rate-limit';
import { ensureAuthenticatedApi } from '../middleware/auth';

const router = Router();

// Public write path — rate-limited
router.post(PEOPLE_PATHS.SIGNAL, signalRateLimiter, postSignal);

// Public read — fairness-weighted random eligible person (no auth, no limiter)
router.get(PEOPLE_PATHS.RANDOM, getRandomPerson);

// Public read — two distinct eligible people for pairwise preference (Pairwise Preference Loop)
router.get(PEOPLE_PATHS.RANDOM_PAIR, getRandomPair);

// Public read — four distinct eligible people for ranked-choice 4-option UI
router.get(PEOPLE_PATHS.RANDOM_QUAD, getRandomQuad);

// Admin read/write — require authentication; 401 JSON when unauthenticated (NFR-04)
router.get(PEOPLE_PATHS.ADMIN_LIST, ensureAuthenticatedApi, getPeopleAdmin);
router.post(PEOPLE_PATHS.ADMIN_LIST, ensureAuthenticatedApi, createPerson);
router.put(PEOPLE_PATHS.ADMIN_PERSON, ensureAuthenticatedApi, updatePerson);
router.delete(PEOPLE_PATHS.ADMIN_PERSON, ensureAuthenticatedApi, deletePerson);

export default router;
