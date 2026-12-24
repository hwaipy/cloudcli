import { expect, test } from 'vitest';

import { formatCompactAge, formatDuration } from '@/shared/utils';

test.each([
  [59, '59s'], [60, '1min 00s'], [3599, '59min 59s'],
  [3600, '1h 00min 00s'], [3661, '1h 01min 01s'],
  [7384, '2h 03min 04s'], [360000, '100h 00min 00s'],
])('formats %i seconds as %s', (seconds, expected) => {
  expect(formatDuration(seconds * 1000)).toBe(expected);
});


test.each([NaN, Infinity, -1000])('invalid duration %s remains unknown', value => {
  expect(formatDuration(value)).toBe('—');
});

test('relative badges share min/h/d units and do not round across boundaries', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const age = (seconds: number) => formatCompactAge(new Date(now.getTime() - seconds * 1000).toISOString(), now);
  expect(age(-10)).toBe('<1min');
  expect(age(59)).toBe('<1min');
  expect(age(60)).toBe('1min');
  expect(age(3599)).toBe('59min');
  expect(age(3600)).toBe('1h');
  expect(age(86399)).toBe('23h');
  expect(age(86400)).toBe('1d');
  expect(formatCompactAge('invalid', now)).toBe('');
  expect(formatCompactAge(null, now)).toBe('');
});
