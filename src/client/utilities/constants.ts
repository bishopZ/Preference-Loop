// The identifier used in local storage
export const LOCAL_STORAGE_ID = '2026-Boilerplate';

export const META = {
  PREVIEW_IMAGE: 'https://raw.githubusercontent.com/bishopz/2026-boilerplate/main/public/preview.png',
  FALLBACK: 'https://github.com/bishopz/2026-boilerplate',
  AUTHOR: 'BishopZ',
  KEYWORDS: 'boilerplate, react, node.js, express, typescript, local-first, encryption, authentication',
  LANGUAGE: 'English',
  REVISIT_AFTER: '7 days',
  GENERATOR: 'Vite',
  OG_TYPE: 'website',
  LOCALE: 'en_US',
  TWITTER_CARD: 'summary_large_image',
  TWITTER_SITE: '@bishopz',
  THEME_COLOR: '#ffffff',
  MOBILE_WEB_APP_CAPABLE: 'yes',
  APPLE_STATUS_BAR_STYLE: 'default',
} as const;

export const ROUTES = {
  HOME: '/',
  PAIR: '/pair',
  LOGIN: '/login',
  ABOUT: '/about',
  POLICIES: '/policies',
  LOGOUT: '/logout',
  ADMIN_PEOPLE: '/admin/people',
  ADMIN_PEOPLE_NEW: '/admin/people/new',
  ADMIN_PEOPLE_EDIT: '/admin/people/:id/edit',
} as const;

/** Builds the concrete edit path for a person id. */
export const adminPeopleEditPath = (id: string): string =>
  ROUTES.ADMIN_PEOPLE_EDIT.replace(':id', id);

export const API_PATHS = {
  LOGIN: '/login/password',
  LOGOUT: '/logout',
  SESSION: '/api/session',
  KEY: '/api/key',
  ADMIN_PEOPLE: '/api/admin/people',
  PEOPLE_RANDOM: '/api/people/random',
  PEOPLE_RANDOM_PAIR: '/api/people/random-pair',
  PEOPLE_RANDOM_QUAD: '/api/people/random-quad',
  PEOPLE_SIGNAL: '/api/people/signal',
} as const;

