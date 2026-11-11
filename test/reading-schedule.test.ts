import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextReadingPush, parseFrequency } from '../src/recommendations/schedule.js';

test('daily counts have distinct daytime slots and invalid schedules are rejected', () => {
  assert.deepEqual(parseFrequency('每天3次'), { times: ['09:00', '15:00', '21:00'], everyDays: 1 });
  assert.deepEqual(parseFrequency('18:00,09:00,18:00'), {
    times: ['09:00', '18:00'],
    everyDays: 1,
  });
  for (const invalid of ['每天0次', '每天21次', '每0天', '每366天', '25:00', '09:60', '09:00,']) {
    assert.equal(parseFrequency(invalid), null, invalid);
  }
});

test('overdue interval deliveries skip missed occurrences while preserving the original cycle', () => {
  const frequency = { times: ['09:00', '18:00'], everyDays: 3 };
  // UTC+8: Nov 1 09:00 anchor, active days Nov 1, 4, 7, 10.
  const anchor = Date.UTC(2026, 10, 1, 1);
  assert.equal(nextReadingPush(frequency, anchor, anchor), Date.UTC(2026, 10, 1, 10));
  assert.equal(
    nextReadingPush(frequency, anchor, Date.UTC(2026, 10, 5, 0)),
    Date.UTC(2026, 10, 7, 1),
  );
  assert.equal(
    nextReadingPush(frequency, anchor, Date.UTC(2026, 10, 7, 4)),
    Date.UTC(2026, 10, 7, 10),
  );
  assert.equal(
    nextReadingPush(frequency, anchor, Date.UTC(2026, 10, 7, 10)),
    Date.UTC(2026, 10, 10, 1),
  );
});
