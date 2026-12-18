import type { Express } from 'express';

// `app` is a parameter, so the scanner cannot know which application this is.
export function registerExtra(app: Express): void {
  app.get('/extra', (_req, res) => {
    res.send('extra');
  });
}
