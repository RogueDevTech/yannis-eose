import { describe, expect, it } from 'vitest';
import { parseCron } from './NotificationsAutomationsPanel';

describe('parseCron (automation schedule back into the form)', () => {
  it('reads the three presets and the time', () => {
    expect(parseCron('0 9 * * *')).toEqual({ preset: 'daily', time: '09:00' });
    expect(parseCron('30 8 * * 1')).toEqual({ preset: 'monday', time: '08:30' });
    expect(parseCron('5 17 * * 1-5')).toEqual({ preset: 'weekday', time: '17:05' });
  });

  it('anything else is a custom cron', () => {
    expect(parseCron('*/15 * * * *').preset).toBe('custom');
    expect(parseCron('0 9 1 * *').preset).toBe('custom');
    expect(parseCron(null).preset).toBe('custom');
  });
});
