import { BadRequestException } from '@nestjs/common';
import { AssetMetadataKey } from 'src/enum';
import { AssetService } from 'src/services/asset.service';
import { authStub } from 'test/fixtures/auth.stub';
import { newTestService, ServiceMocks } from 'test/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  readFile: vi.fn().mockResolvedValue(Buffer.from('jpeg')),
}));

describe('AssetService.identifySubject', () => {
  let sut: AssetService;
  let mocks: ServiceMocks;
  let sent: FormData | undefined;

  const inat = {
    common_ancestor: { score: 100, taxon: { name: 'Accipitridae', preferred_common_name: 'Hawks, Eagles, and Kites' } },
    results: [
      {
        combined_score: 48.4,
        taxon: { name: 'Astur cooperii', preferred_common_name: "Cooper's Hawk", iconic_taxon_name: 'Aves' },
      },
    ],
  };

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AssetService));
    sent = undefined;
    vi.stubEnv('INAT_CLIENT_ID', 'id');
    vi.stubEnv('INAT_CLIENT_SECRET', 'secret');
    vi.stubEnv('INAT_USERNAME', 'user');
    vi.stubEnv('INAT_PASSWORD', 'password');
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes('oauth')) {
          return Promise.resolve(Response.json({ access_token: 'token' }));
        }
        sent = init?.body as FormData;
        return Promise.resolve(Response.json(inat));
      }),
    );
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
    mocks.assetJob.getForOcr.mockResolvedValue({ previewFile: '/preview.jpeg' } as any);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('sends where and when it was taken, and saves the group it is sure of', async () => {
    mocks.asset.getById.mockResolvedValue({
      localDateTime: new Date('2025-06-01T14:15:29.000Z'),
      fileCreatedAt: new Date('2025-06-01T18:15:29.000Z'),
      exifInfo: { latitude: 40.5, longitude: -75.25 },
    } as any);

    const response = await sut.identifySubject(authStub.admin, 'asset-1');

    expect(sent?.get('lat')).toBe('40.5');
    expect(sent?.get('lng')).toBe('-75.25');
    expect(sent?.get('observed_on')).toBe('2025-06-01');
    const ancestor = { scientificName: 'Accipitridae', commonName: 'Hawks, Eagles, and Kites', score: 100 };
    expect(response).toMatchObject({ located: true, commonAncestor: ancestor });
    expect(response.results[0]).toMatchObject({ commonName: "Cooper's Hawk", score: 48.4 });
    expect(mocks.asset.upsertMetadata).toHaveBeenCalledWith('asset-1', [
      { key: AssetMetadataKey.Species, value: expect.objectContaining({ located: true, ancestor }) },
    ]);
  });

  it('says so when there is no place to send', async () => {
    mocks.asset.getById.mockResolvedValue({
      localDateTime: null,
      fileCreatedAt: null,
      exifInfo: { latitude: null, longitude: null },
    } as any);

    const response = await sut.identifySubject(authStub.admin, 'asset-1');

    expect(sent?.has('lat')).toBe(false);
    expect(sent?.has('observed_on')).toBe(false);
    expect(response.located).toBe(false);
    expect(mocks.asset.upsertMetadata).toHaveBeenCalledWith('asset-1', [
      { key: AssetMetadataKey.Species, value: expect.objectContaining({ located: false }) },
    ]);
  });

  it('sends nothing for a photo someone else shared', async () => {
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
    mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set(['asset-1']));
    mocks.access.asset.checkPartnerAccess.mockResolvedValue(new Set(['asset-1']));

    await expect(sut.identifySubject(authStub.user1, 'asset-1')).rejects.toBeInstanceOf(BadRequestException);

    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.asset.upsertMetadata).not.toHaveBeenCalled();
  });
});
