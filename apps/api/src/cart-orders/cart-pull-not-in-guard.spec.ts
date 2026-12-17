import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * External-form cart orders have no source cart (cart_orders.source_cart_id is
 * NULL). `x NOT IN (SELECT source_cart_id FROM cart_orders)` is then never true,
 * so the cart pull found 0 carts on every run from Dec 14 2026 until fixed.
 * "Not yet pulled" must be NOT EXISTS (... source_cart_id = ca.id).
 */
function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return tsFiles(p);
    return p.endsWith('.ts') && !p.endsWith('.spec.ts') ? [p] : [];
  });
}

describe('cart pull: no NOT IN over cart_orders.source_cart_id', () => {
  it('no API source uses NOT IN (SELECT source_cart_id ...) outside a comment', () => {
    const offenders: string[] = [];
    for (const file of tsFiles(join(__dirname, '..'))) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const code = line.replace(/\/\/.*$/, '').replace(/--.*$/, '');
          if (/NOT\s+IN\s*\(\s*SELECT\s+[\w.]*source_cart_id/i.test(code)) offenders.push(`${file}:${i + 1}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});
