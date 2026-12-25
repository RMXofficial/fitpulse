// Estimated one-rep max from logged sets (src/strength.js).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.ENV_FILE = '/nonexistent';
process.env.APP_SECRET = 'test-secret-0123456789';
process.env.DEMO = '1';

const { openDb, kvSet } = await import('../src/db.js');
const { e1rm, weightFor, readinessFactor, logSet, deleteSet, exerciseSummary } = await import('../src/strength.js');

before(() => { openDb(':memory:'); kvSet('tz', 'Europe/Berlin'); });

test('e1RM: Epley/Brzycki average, reps in reserve count as reps', () => {
  assert.equal(e1rm(100, 1), 100);
  assert.equal(e1rm(80, 5, 0), 91.7);   // Epley 93.3, Brzycki 90.0
  assert.equal(e1rm(80, 5, 2), 97.3);   // 7 effective reps: Epley 98.7, Brzycki 96.0
  assert.equal(e1rm(80, 11), 109.3);    // Epley only above 10
  assert.equal(e1rm(80, 10, 3), null);  // 13 effective reps: too far from a max to trust
  assert.equal(e1rm(0, 5), null);
});

test('working weights invert the same formulas and round to 2.5 kg', () => {
  assert.equal(weightFor(100, 5, 2), 82.5);
  assert.equal(weightFor(100, 1, 0), 100);
  assert.equal(weightFor(e1rm(80, 5, 2), 5, 2), 80);
});

test('readiness lowers today\'s expected max on poor recovery', () => {
  assert.equal(readinessFactor(80).factor, 1);
  assert.equal(readinessFactor(50).factor, 0.97);
  assert.equal(readinessFactor(20).factor, 0.93);
  assert.equal(readinessFactor(null).factor, 1);
});

test('logging sets builds history, best and today\'s suggestion', () => {
  const day = 86400e3, now = Date.now();
  logSet({ exercise: 'Bench press', weightKg: 75, reps: 5, rir: 2, ts: now - 14 * day });
  logSet({ exercise: 'Bench press', weightKg: 80, reps: 5, rir: 2, ts: now - 60000 });
  const r = logSet({ exercise: 'Bench press', weightKg: 80, reps: 6, rir: 1 });
  assert.equal(r.e1rm, 97.3);
  const s = exerciseSummary('Bench press');
  assert.equal(s.history.length, 2);            // one best value per day
  assert.equal(s.best.e1rm, 97.3);
  assert.equal(s.today.expectedMax, 95);        // no recovery data → factor 1, rounded DOWN to a plate
  assert.equal(s.sets.length, 2);
  assert.ok(s.today.suggest.every((x) => x.weightKg > 60 && x.weightKg < 100));
  assert.ok(deleteSet(s.sets[0].id));
  assert.equal(exerciseSummary('Bench press').sets.length, 1);
});
