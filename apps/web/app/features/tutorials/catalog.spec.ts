import { describe, expect, it } from 'vitest';
import {
  TUTORIALS,
  searchTutorials,
  suggestedFor,
  tutorialForPath,
  type Tutorial,
} from './catalog';

const published = (list: Tutorial[]): Tutorial[] =>
  list.map((t) => ({ ...t, desktop: { driveFileId: `d${t.id}`, seconds: 90 } }));

describe('tutorial catalog', () => {
  it('has unique ids and no em dashes in user-facing text', () => {
    expect(new Set(TUTORIALS.map((t) => t.id)).size).toBe(TUTORIALS.length);
    for (const t of TUTORIALS) {
      const text = [t.title, t.summary, t.audience, ...t.parts, ...t.keywords].join(' ');
      expect(text).not.toContain('—');
    }
  });

  it.each([
    ['how permission works', '05'],
    ['how do I approve a discount', '05'],
    ['clock in', '04'],
    ['my absences and pay', '04'],
    ['switch to Ghana', '03'],
    ['install on my phone', '01'],
    ['forgot password login', '01'],
    ['where are my notifications', '02'],
    ['how to order', '06'],
    ['how do I mark an order delivered', '06'],
    ['cash remittance', '41'],
    ['offline order', '07'],
    ['cart orders', '07'],
    ['delivered follow-up', '07'],
    ['cedis', '08'],
    ['check number', '08'],
    ['schedule callback', '10'],
    ['price checked', '11'],
    ['withdraw request', '12'],
    ['reschedule delivery', '13'],
    ['abandoned cart', '15'],
    ['second call', '16'],
    ['compare with original', '17'],
    ['assign to sales', '18'],
    ['team analysis', '19'],
    ['permission requests', '20'],
    ['whatsapp', '21'],
  ])('"%s" finds video %s first', (query, id) => {
    expect(searchTutorials(query)[0]?.id).toBe(id);
  });

  it('returns nothing for stop words only', () => {
    expect(searchTutorials('how do I')).toEqual([]);
  });

  it('suggests from the page only when the video is published', () => {
    const unpublished = TUTORIALS.map(({ desktop: _d, mobile: _m, ...t }) => t as Tutorial);
    expect(tutorialForPath('/admin/permission-requests', unpublished)).toBeNull();
    expect(tutorialForPath('/admin/permission-requests', published(TUTORIALS))?.id).toBe('05');
    expect(tutorialForPath('/admin/orders', published(TUTORIALS))).toBeNull();
    expect(tutorialForPath('/admin/orders/01a2-some-order', published(TUTORIALS))?.id).toBe('06');
    expect(tutorialForPath('/admin/sales/cart-orders', published(TUTORIALS))?.id).toBe('07');
  });

  it('puts unwatched videos for the role first', () => {
    const list = published(TUTORIALS);
    // The rule, not a fixed list (it grows with every video): the role's own videos first,
    // then videos for everyone, each in number order; watched ones drop to the end.
    const ids = (xs: Tutorial[]) => xs.map((t) => t.id);
    const forCloser = ids(list.filter((t) => t.roles.includes('CS_CLOSER'))).sort();
    const forAll = ids(list.filter((t) => t.roles.length === 0)).sort();
    expect(forCloser.length).toBeGreaterThan(0);
    expect(ids(suggestedFor('CS_CLOSER', new Set(), list, 100))).toEqual([...forCloser, ...forAll]);
    const watched = new Set([...forCloser, forAll[0]!]);
    expect(ids(suggestedFor('CS_CLOSER', watched, list, 2))).toEqual(forAll.slice(1, 3));
    expect(suggestedFor('HEAD_OF_CS', new Set(), list)[0]?.id).toBe('03');
    // Manager-only videos are not suggested to a closer.
    expect(suggestedFor('CS_CLOSER', new Set(), list, 10).some((t) => t.id === '03')).toBe(false);
  });
});
