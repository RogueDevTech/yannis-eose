import { describe, expect, it } from 'vitest';
import {
  ASSET_FOLDERS,
  DEFAULT_ASSET_MAX_BYTES,
  buildEnvScopedAssetKey,
  buildProductGalleryRehostKey,
  buildPublicObjectUrl,
  isAssetUploadedBy,
  resolveAssetAccess,
  resolveAssetMaxBytes,
} from './asset-storage';

describe('asset storage helpers', () => {
  it('builds env-scoped keys for direct uploads', () => {
    const now = new Date('2026-05-12T08:30:00.000Z');
    const key = buildEnvScopedAssetKey({
      folder: ASSET_FOLDERS.RECEIPTS,
      fileName: 'My Receipt.PNG',
      envPrefix: 'dev',
      now,
      randomSuffix: 'abc123',
    });

    expect(key).toBe(
      `dev/finance/receipts/2026/05/12/${now.getTime()}-abc123-my_receipt.png`,
    );
  });

  it('builds product gallery rehost keys with product scoping', () => {
    const now = new Date('2026-05-12T08:30:00.000Z');
    const key = buildProductGalleryRehostKey({
      productId: 'prod-123',
      extension: 'jpg',
      envPrefix: 'dev',
      now,
      randomSuffix: 'img001',
    });

    expect(key).toBe(
      `dev/products/gallery/prod-123/2026/05/12/${now.getTime()}-img001.jpg`,
    );
  });

  it('caps images at the 2 MB default but allows 10 MB for onboarding docs', () => {
    expect(DEFAULT_ASSET_MAX_BYTES).toBe(2 * 1024 * 1024);
    expect(resolveAssetMaxBytes(ASSET_FOLDERS.RECEIPTS)).toBe(2 * 1024 * 1024);
    expect(resolveAssetMaxBytes(ASSET_FOLDERS.PRODUCT_IMAGES)).toBe(2 * 1024 * 1024);
    expect(resolveAssetMaxBytes(ASSET_FOLDERS.ONBOARDING_DOCS)).toBe(10 * 1024 * 1024);
  });

  it('builds a public URL that preserves path separators', () => {
    const url = buildPublicObjectUrl({
      bucket: 'dev-yannis-assets',
      key: 'dev/products/images/uploads/2026/05/12/test image.png',
    });

    expect(url).toBe(
      'https://storage.googleapis.com/dev-yannis-assets/dev/products/images/uploads/2026/05/12/test%20image.png',
    );
  });

  it('records the uploader in the key only when asked', () => {
    const me = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
    const other = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
    const args = { folder: ASSET_FOLDERS.ONBOARDING_DOCS, fileName: 'my-id.pdf', envPrefix: 'prod' };
    const key = buildEnvScopedAssetKey({ ...args, uploaderId: me });
    expect(isAssetUploadedBy(key, me)).toBe(true);
    expect(isAssetUploadedBy(key, other)).toBe(false);
    expect(isAssetUploadedBy(buildEnvScopedAssetKey(args), me)).toBe(false);
  });

  it('does not take an uploader marker from the file name', () => {
    const me = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
    const key = buildEnvScopedAssetKey({
      folder: ASSET_FOLDERS.ONBOARDING_DOCS,
      fileName: `u${me.replace(/-/g, '')}-id.pdf`,
      envPrefix: 'prod',
    });
    expect(isAssetUploadedBy(key, me)).toBe(false);
  });

  it('classifies who may open each upload folder', () => {
    const access = Object.fromEntries(
      Object.values(ASSET_FOLDERS).map((folder) => [
        folder,
        resolveAssetAccess(buildEnvScopedAssetKey({ folder, fileName: 'a.png', envPrefix: 'prod' }), 'prod'),
      ]),
    );
    expect(access).toEqual({
      'product-images': 'public',
      'onboarding-docs': 'staff-record',
      'tax-docs': 'staff-record',
      imports: 'import',
      screenshots: 'internal',
      receipts: 'internal',
      'delivery-proof': 'internal',
      invoices: 'internal',
    });
    expect(
      resolveAssetAccess(buildProductGalleryRehostKey({ productId: 'p', extension: 'jpg', envPrefix: 'prod' }), 'prod'),
    ).toBe('public');
  });

  it('refuses other environments, unknown folders and path tricks', () => {
    for (const key of [
      '',
      'prod',
      'dev/finance/receipts/a.png',
      'prod/secrets/a.png',
      'prod/hr/onboarding-docs-old/a.png',
      'prod/products/gallery/../../hr/onboarding-docs/a.pdf',
      'prod/products/gallery//a.png',
      '/prod/products/gallery/a.png',
    ]) {
      expect(resolveAssetAccess(key, 'prod')).toBeNull();
    }
  });
});
