/**
 * The switch for rendered-page screenshots in reviews. They are not built
 * (docs/decisions/0047-review-screenshots-not-built.md), so it is a constant and nothing calls it in the app.
 * No reader of an environment variable or a system setting was found for this switch (searches in the record).
 */
export function screenshotsAvailable(): boolean {
  return false;
}
