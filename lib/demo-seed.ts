export const DEMO_SEED_TIMESTAMP = "2026-01-15T12:00:00.000Z";

export function demoNow(): string {
  return DEMO_SEED_TIMESTAMP;
}

export function seededIso(offsetMinutes: number): string {
  const base = new Date(DEMO_SEED_TIMESTAMP).getTime();
  return new Date(base + offsetMinutes * 60_000).toISOString();
}
