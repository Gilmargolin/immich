import { BadRequestException, Injectable } from '@nestjs/common';
import _ from 'lodash';
import { DateTime, Duration } from 'luxon';
import { readFile } from 'node:fs/promises';
import { JOBS_ASSET_PAGINATION_SIZE } from 'src/constants';
import { AssetFile } from 'src/database';
import { OnJob } from 'src/decorators';
import { AssetResponseDto, SanitizedAssetResponseDto, mapAsset } from 'src/dtos/asset-response.dto';
import {
  AssetBulkDeleteDto,
  AssetBulkUpdateDto,
  AssetCopyDto,
  AssetJobName,
  AssetJobsDto,
  AssetMetadataBulkDeleteDto,
  AssetMetadataBulkResponseDto,
  AssetMetadataBulkUpsertDto,
  AssetMetadataResponseDto,
  AssetMetadataUpsertDto,
  AssetStatsDto,
  UpdateAssetDto,
  mapStats,
} from 'src/dtos/asset.dto';
import { AuthDto } from 'src/dtos/auth.dto';
import {
  AssetEditAction,
  AssetEditActionItem,
  AssetEditsCreateDto,
  AssetEditsResponseDto,
  AssetLensProfileResponseDto,
  AssetSegmentFromBoxDto,
  AssetSegmentResponseDto,
  AssetSubjectDetectionResponseDto,
  SubjectRole,
} from 'src/dtos/editing.dto';
import { IdentifyGroupDto, IdentifyResponseDto, IdentifyResultDto } from 'src/dtos/identify.dto';
import { AssetOcrResponseDto } from 'src/dtos/ocr.dto';
import {
  AssetFileType,
  AssetMetadataKey,
  AssetStatus,
  AssetType,
  AssetVisibility,
  JobName,
  JobStatus,
  Permission,
  QueueName,
} from 'src/enum';
import { BaseService } from 'src/services/base.service';
import { JobItem, JobOf } from 'src/types';
import { requireElevatedPermission } from 'src/utils/access';
import {
  getAssetFiles,
  getDimensions,
  getMyPartnerIds,
  isPanorama,
  onAfterUnlink,
  onBeforeLink,
  onBeforeUnlink,
} from 'src/utils/asset.util';
import { updateLockedColumns } from 'src/utils/database';
import { extractTimeZone } from 'src/utils/date';
import { resolveLensProfile } from 'src/utils/lens-profile';
import { detectSubjects, segmentFromBox } from 'src/utils/subject-detection';
import { transformOcrBoundingBox } from 'src/utils/transform';

@Injectable()
export class AssetService extends BaseService {
  private inatToken: string | null = null;
  private inatTokenExpiry = 0;

  private inatJwtExpiry(jwt: string): number {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()) as { exp: number };
    return payload.exp * 1000;
  }

  private async getInatToken(): Promise<string> {
    if (this.inatToken && Date.now() < this.inatTokenExpiry - 60_000) {
      return this.inatToken;
    }

    // Path 1: OAuth ROPC with app credentials (preferred — auto-refreshes forever)
    const clientId = process.env.INAT_CLIENT_ID;
    const clientSecret = process.env.INAT_CLIENT_SECRET;
    const login = process.env.INAT_USERNAME ?? process.env.INAT_EMAIL;
    const password = process.env.INAT_PASSWORD;

    if (clientId && clientSecret && login && password) {
      const body = new URLSearchParams({
        grant_type: 'password',
        client_id: clientId,
        client_secret: clientSecret,
        username: login,
        password,
      });
      const oauthResp = await fetch('https://www.inaturalist.org/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
      });
      if (oauthResp.ok) {
        const { access_token } = (await oauthResp.json()) as { access_token: string };
        // OAuth tokens from iNaturalist don't expire — cache for 23 h to be safe
        this.inatToken = access_token;
        this.inatTokenExpiry = Date.now() + 23 * 60 * 60 * 1000;
        return this.inatToken;
      }
    }

    // Path 2: Static JWT in env (set INAT_API_TOKEN; expires every 24 h)
    const staticToken = process.env.INAT_API_TOKEN;
    if (staticToken) {
      const expiry = this.inatJwtExpiry(staticToken);
      if (Date.now() < expiry - 60_000) {
        this.inatToken = staticToken;
        this.inatTokenExpiry = expiry;
        return this.inatToken;
      }
      throw new BadRequestException(
        'iNaturalist token expired. Run ~/Cursor/inat-refresh.sh on your Mac to get a new one.',
      );
    }

    throw new BadRequestException(
      'iNaturalist not configured. Set INAT_CLIENT_ID, INAT_CLIENT_SECRET, INAT_USERNAME, and INAT_PASSWORD in the server environment.',
    );
  }

  async getStatistics(auth: AuthDto, dto: AssetStatsDto) {
    if (dto.visibility === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
    }

    const stats = await this.assetRepository.getStatistics(auth.user.id, dto);
    return mapStats(stats);
  }

  async getRandom(auth: AuthDto, count: number): Promise<AssetResponseDto[]> {
    const partnerIds = await getMyPartnerIds({
      userId: auth.user.id,
      repository: this.partnerRepository,
      timelineEnabled: true,
    });
    const assets = await this.assetRepository.getRandom([auth.user.id, ...partnerIds], count);
    return assets.map((a) => mapAsset(a, { auth }));
  }

  async getUserAssetsByDeviceId(auth: AuthDto, deviceId: string) {
    return this.assetRepository.getAllByDeviceId(auth.user.id, deviceId);
  }

  async get(auth: AuthDto, id: string): Promise<AssetResponseDto | SanitizedAssetResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });

    const asset = await this.assetRepository.getById(id, {
      exifInfo: true,
      owner: true,
      faces: { person: true },
      stack: { assets: true },
      edits: true,
      tags: true,
    });

    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    if (auth.sharedLink && !auth.sharedLink.showExif) {
      return mapAsset(asset, { stripMetadata: true, withStack: true, auth });
    }

    const data = mapAsset(asset, { withStack: true, auth });

    if (auth.sharedLink) {
      delete data.owner;
    }

    if (data.ownerId !== auth.user.id || auth.sharedLink) {
      data.people = [];
    }

    return data;
  }

  async update(auth: AuthDto, id: string, dto: UpdateAssetDto): Promise<AssetResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });

    const { description, dateTimeOriginal, latitude, longitude, rating, ...rest } = dto;
    const repos = { asset: this.assetRepository, event: this.eventRepository };

    let previousMotion: { id: string } | null = null;
    if (rest.livePhotoVideoId) {
      await onBeforeLink(repos, { userId: auth.user.id, livePhotoVideoId: rest.livePhotoVideoId });
    } else if (rest.livePhotoVideoId === null) {
      const asset = await this.findOrFail(id);
      if (asset.livePhotoVideoId) {
        previousMotion = await onBeforeUnlink(repos, { livePhotoVideoId: asset.livePhotoVideoId });
      }
    }

    await this.updateExif({ id, description, dateTimeOriginal, latitude, longitude, rating });

    const asset = await this.assetRepository.update({ id, ...rest });

    if (previousMotion && asset) {
      await onAfterUnlink(repos, {
        userId: auth.user.id,
        livePhotoVideoId: previousMotion.id,
        visibility: asset.visibility,
      });
    }

    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    return mapAsset(asset, { auth });
  }

  async updateAll(auth: AuthDto, dto: AssetBulkUpdateDto): Promise<void> {
    const {
      ids,
      isFavorite,
      visibility,
      dateTimeOriginal,
      latitude,
      longitude,
      rating,
      description,
      duplicateId,
      dateTimeRelative,
      timeZone,
    } = dto;
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids });

    const assetDto = _.omitBy({ isFavorite, visibility, duplicateId }, _.isUndefined);
    const exifDto = _.omitBy(
      {
        latitude,
        longitude,
        rating,
        description,
        dateTimeOriginal,
      },
      _.isUndefined,
    );

    if (Object.keys(exifDto).length > 0) {
      await this.assetRepository.updateAllExif(ids, exifDto);
    }

    const extractedTimeZone = extractTimeZone(dateTimeOriginal);

    if (
      (dateTimeRelative !== undefined && dateTimeRelative !== 0) ||
      timeZone !== undefined ||
      extractedTimeZone?.type === 'fixed'
    ) {
      await this.assetRepository.updateDateTimeOriginal(ids, dateTimeRelative, timeZone ?? extractedTimeZone?.name);
    }

    if (Object.keys(assetDto).length > 0) {
      await this.assetRepository.updateAll(ids, assetDto);
    }

    if (visibility === AssetVisibility.Locked) {
      await this.albumRepository.removeAssetsFromAll(ids);
    }

    await this.jobRepository.queueAll(ids.map((id) => ({ name: JobName.SidecarWrite, data: { id } })));
  }

  async copy(
    auth: AuthDto,
    {
      sourceId,
      targetId,
      albums = true,
      sidecar = true,
      sharedLinks = true,
      stack = true,
      favorite = true,
    }: AssetCopyDto,
  ) {
    await this.requireAccess({ auth, permission: Permission.AssetCopy, ids: [sourceId, targetId] });
    const sourceAsset = await this.assetRepository.getForCopy(sourceId);
    const targetAsset = await this.assetRepository.getForCopy(targetId);

    if (!sourceAsset || !targetAsset) {
      throw new BadRequestException('Both assets must exist');
    }

    if (sourceId === targetId) {
      throw new BadRequestException('Source and target id must be distinct');
    }

    if (albums) {
      await this.albumRepository.copyAlbums({ sourceAssetId: sourceId, targetAssetId: targetId });
    }

    if (sharedLinks) {
      await this.sharedLinkAssetRepository.copySharedLinks({ sourceAssetId: sourceId, targetAssetId: targetId });
    }

    if (stack) {
      await this.copyStack({ sourceAsset, targetAsset });
    }

    if (favorite) {
      await this.assetRepository.update({ id: targetId, isFavorite: sourceAsset.isFavorite });
    }

    if (sidecar) {
      await this.copySidecar({ sourceAsset, targetAsset });
    }
  }

  private async copyStack({
    sourceAsset,
    targetAsset,
  }: {
    sourceAsset: { id: string; stackId: string | null };
    targetAsset: { id: string; stackId: string | null };
  }) {
    if (!sourceAsset.stackId) {
      return;
    }

    if (targetAsset.stackId) {
      await this.stackRepository.merge({ sourceId: sourceAsset.stackId, targetId: targetAsset.stackId });
      await this.stackRepository.delete(sourceAsset.stackId);
    } else {
      await this.assetRepository.update({ id: targetAsset.id, stackId: sourceAsset.stackId });
    }
  }

  private async copySidecar({
    sourceAsset,
    targetAsset,
  }: {
    sourceAsset: { files: AssetFile[] };
    targetAsset: { id: string; files: AssetFile[]; originalPath: string };
  }) {
    const { sidecarFile: sourceFile } = getAssetFiles(sourceAsset.files);
    if (!sourceFile?.path) {
      return;
    }

    const { sidecarFile: targetFile } = getAssetFiles(targetAsset.files ?? []);
    if (targetFile?.path) {
      await this.storageRepository.unlink(targetFile.path);
    }

    await this.storageRepository.copyFile(sourceFile.path, `${targetAsset.originalPath}.xmp`);
    await this.assetRepository.upsertFile({
      assetId: targetAsset.id,
      path: `${targetAsset.originalPath}.xmp`,
      type: AssetFileType.Sidecar,
    });
    await this.jobRepository.queue({ name: JobName.AssetExtractMetadata, data: { id: targetAsset.id } });
  }

  @OnJob({ name: JobName.AssetDeleteCheck, queue: QueueName.BackgroundTask })
  async handleAssetDeletionCheck(): Promise<JobStatus> {
    const config = await this.getConfig({ withCache: false });
    const trashedDays = config.trash.enabled ? config.trash.days : 0;
    const trashedBefore = DateTime.now()
      .minus(Duration.fromObject({ days: trashedDays }))
      .toJSDate();

    let chunk: Array<{ id: string; isOffline: boolean }> = [];
    const queueChunk = async () => {
      if (chunk.length > 0) {
        await this.jobRepository.queueAll(
          chunk.map(({ id, isOffline }) => ({
            name: JobName.AssetDelete,
            data: { id, deleteOnDisk: !isOffline },
          })),
        );
        chunk = [];
      }
    };

    const assets = this.assetJobRepository.streamForDeletedJob(trashedBefore);
    for await (const asset of assets) {
      chunk.push(asset);
      if (chunk.length >= JOBS_ASSET_PAGINATION_SIZE) {
        await queueChunk();
      }
    }

    await queueChunk();

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetDelete, queue: QueueName.BackgroundTask })
  async handleAssetDeletion(job: JobOf<JobName.AssetDelete>): Promise<JobStatus> {
    const { id, deleteOnDisk } = job;

    const asset = await this.assetJobRepository.getForAssetDeletion(id);

    if (!asset) {
      return JobStatus.Failed;
    }

    // replace the parent of the stack children with a new asset
    if (asset.stack?.primaryAssetId === id) {
      // this only includes timeline visible assets and excludes the primary asset
      const stackAssetIds = asset.stack.assets.map((a) => a.id);
      if (stackAssetIds.length >= 2) {
        const newPrimaryAssetId = stackAssetIds.find((a) => a !== id)!;
        await this.stackRepository.update(asset.stack.id, {
          id: asset.stack.id,
          primaryAssetId: newPrimaryAssetId,
        });
      } else {
        await this.stackRepository.delete(asset.stack.id);
      }
    }

    await this.assetRepository.remove(asset);
    if (!asset.libraryId) {
      await this.userRepository.updateUsage(asset.ownerId, -(asset.exifInfo?.fileSizeInByte || 0));
    }

    await this.eventRepository.emit('AssetDelete', { assetId: id, userId: asset.ownerId });

    // delete the motion if it is not used by another asset
    if (asset.livePhotoVideoId) {
      const count = await this.assetRepository.getLivePhotoCount(asset.livePhotoVideoId);
      if (count === 0) {
        await this.jobRepository.queue({
          name: JobName.AssetDelete,
          data: { id: asset.livePhotoVideoId, deleteOnDisk },
        });
      }
    }

    const assetFiles = getAssetFiles(asset.files ?? []);
    const files = [
      assetFiles.thumbnailFile?.path,
      assetFiles.previewFile?.path,
      assetFiles.fullsizeFile?.path,
      assetFiles.editedFullsizeFile?.path,
      assetFiles.editedPreviewFile?.path,
      assetFiles.editedThumbnailFile?.path,
      assetFiles.encodedVideoFile?.path,
    ];

    if (deleteOnDisk && !asset.isOffline) {
      files.push(assetFiles.sidecarFile?.path, asset.originalPath);
    }

    await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: files.filter(Boolean) } });

    return JobStatus.Success;
  }

  async deleteAll(auth: AuthDto, dto: AssetBulkDeleteDto): Promise<void> {
    const { ids, force } = dto;

    await this.requireAccess({ auth, permission: Permission.AssetDelete, ids });
    await this.assetRepository.updateAll(ids, {
      deletedAt: new Date(),
      status: force ? AssetStatus.Deleted : AssetStatus.Trashed,
    });
    await this.eventRepository.emit(force ? 'AssetDeleteAll' : 'AssetTrashAll', {
      assetIds: ids,
      userId: auth.user.id,
    });
  }

  async getMetadata(auth: AuthDto, id: string): Promise<AssetMetadataResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    return this.assetRepository.getMetadata(id);
  }

  async getOcr(auth: AuthDto, id: string): Promise<AssetOcrResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const ocr = await this.ocrRepository.getByAssetId(id);
    const asset = await this.assetRepository.getForOcr(id);

    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    const dimensions = getDimensions({
      exifImageHeight: asset.exifImageHeight,
      exifImageWidth: asset.exifImageWidth,
      orientation: asset.orientation,
    });

    return ocr.map((item) => transformOcrBoundingBox(item, asset.edits, dimensions));
  }

  async identifySubject(auth: AuthDto, id: string): Promise<IdentifyResponseDto> {
    // Owner only: this sends the photo, its place and its date to iNaturalist and saves the result on
    // the asset, so someone who can merely view it (shared album, partner) must not trigger it.
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });

    const asset = await this.assetJobRepository.getForOcr(id);
    if (!asset?.previewFile) {
      throw new BadRequestException('Asset not found or has no preview image');
    }

    const inatToken = await this.getInatToken();

    const fileBuffer = await readFile(asset.previewFile);
    const formData = new FormData();
    formData.append('image', new Blob([new Uint8Array(fileBuffer)], { type: 'image/jpeg' }));

    // Where and when it was taken: iNaturalist then favours what lives there at that time of year.
    // Without it, a North American hawk can come back as a Madagascar Buzzard.
    const details = await this.assetRepository.getById(id, { exifInfo: true });
    const latitude = details?.exifInfo?.latitude;
    const longitude = details?.exifInfo?.longitude;
    const located = typeof latitude === 'number' && typeof longitude === 'number';
    if (located) {
      formData.append('lat', String(latitude));
      formData.append('lng', String(longitude));
    }
    const takenAt = details?.localDateTime ?? details?.fileCreatedAt;
    if (takenAt) {
      formData.append('observed_on', new Date(takenAt).toISOString().slice(0, 10));
    }

    const response = await fetch('https://api.inaturalist.org/v1/computervision/score_image', {
      method: 'POST',
      headers: { Authorization: `Bearer ${inatToken}` },
      body: formData,
    });

    if (!response.ok) {
      throw new BadRequestException(`iNaturalist API error: ${response.status}`);
    }

    const data = (await response.json()) as {
      common_ancestor?: { score: number; taxon: { name: string; preferred_common_name?: string } };
      results: Array<{
        combined_score: number;
        taxon: {
          name: string;
          preferred_common_name?: string;
          iconic_taxon_name?: string;
          wikipedia_url?: string;
          default_photo?: { medium_url: string };
        };
      }>;
    };

    const results: IdentifyResultDto[] = (data.results ?? []).slice(0, 5).map((r) => ({
      scientificName: r.taxon.name,
      commonName: r.taxon.preferred_common_name ?? null,
      iconicTaxon: r.taxon.iconic_taxon_name ?? 'Unknown',
      wikiUrl: r.taxon.wikipedia_url ?? null,
      score: r.combined_score,
      photoUrl: r.taxon.default_photo?.medium_url ?? null,
    }));

    const ancestor = data.common_ancestor;
    const commonAncestor: IdentifyGroupDto | null = ancestor?.taxon
      ? {
          scientificName: ancestor.taxon.name,
          commonName: ancestor.taxon.preferred_common_name ?? null,
          score: ancestor.score,
        }
      : null;

    if (results.length > 0) {
      await this.assetRepository.upsertMetadata(id, [
        { key: AssetMetadataKey.Species, value: { ...results[0], located, ancestor: commonAncestor } },
      ]);
    }

    return { results, located, commonAncestor };
  }

  async upsertBulkMetadata(auth: AuthDto, dto: AssetMetadataBulkUpsertDto): Promise<AssetMetadataBulkResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.items.map((item) => item.assetId) });

    const uniqueKeys = new Set<string>();
    for (const item of dto.items) {
      const key = `(${item.assetId}, ${item.key})`;
      if (uniqueKeys.has(key)) {
        throw new BadRequestException(`Duplicate items are not allowed: "${key}"`);
      }

      uniqueKeys.add(key);
    }

    return this.assetRepository.upsertBulkMetadata(dto.items);
  }

  async upsertMetadata(auth: AuthDto, id: string, dto: AssetMetadataUpsertDto): Promise<AssetMetadataResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });

    const uniqueKeys = new Set<string>();
    for (const { key } of dto.items) {
      if (uniqueKeys.has(key)) {
        throw new BadRequestException(`Duplicate items are not allowed: "${key}"`);
      }

      uniqueKeys.add(key);
    }

    return this.assetRepository.upsertMetadata(id, dto.items);
  }

  async getMetadataByKey(auth: AuthDto, id: string, key: string): Promise<AssetMetadataResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });

    const item = await this.assetRepository.getMetadataByKey(id, key);
    if (!item) {
      throw new BadRequestException(`Metadata with key "${key}" not found for asset with id "${id}"`);
    }
    return item;
  }

  async deleteMetadataByKey(auth: AuthDto, id: string, key: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });
    return this.assetRepository.deleteMetadataByKey(id, key);
  }

  async deleteBulkMetadata(auth: AuthDto, dto: AssetMetadataBulkDeleteDto) {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.items.map((item) => item.assetId) });
    await this.assetRepository.deleteBulkMetadata(dto.items);
  }

  async run(auth: AuthDto, dto: AssetJobsDto) {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.assetIds });

    const jobs: JobItem[] = [];

    for (const id of dto.assetIds) {
      switch (dto.name) {
        case AssetJobName.REFRESH_FACES: {
          jobs.push({ name: JobName.AssetDetectFaces, data: { id } });
          break;
        }

        case AssetJobName.REFRESH_METADATA: {
          jobs.push({ name: JobName.AssetExtractMetadata, data: { id } });
          break;
        }

        case AssetJobName.REGENERATE_THUMBNAIL: {
          jobs.push({ name: JobName.AssetGenerateThumbnails, data: { id } });
          break;
        }

        case AssetJobName.TRANSCODE_VIDEO: {
          jobs.push({ name: JobName.AssetEncodeVideo, data: { id } });
          break;
        }
      }
    }

    await this.jobRepository.queueAll(jobs);
  }

  private async findOrFail(id: string) {
    const asset = await this.assetRepository.getById(id);
    if (!asset) {
      throw new BadRequestException('Asset not found');
    }
    return asset;
  }

  private async updateExif(dto: {
    id: string;
    description?: string;
    dateTimeOriginal?: string;
    latitude?: number;
    longitude?: number;
    rating?: number | null;
  }) {
    const { id, description, dateTimeOriginal, latitude, longitude, rating } = dto;
    const writes = _.omitBy(
      {
        description,
        dateTimeOriginal,
        timeZone: extractTimeZone(dateTimeOriginal)?.name,
        latitude,
        longitude,
        rating,
      },
      _.isUndefined,
    );

    if (Object.keys(writes).length > 0) {
      await this.assetRepository.upsertExif(
        updateLockedColumns({
          assetId: id,
          ...writes,
        }),
        { lockedPropertiesBehavior: 'append' },
      );
      await this.jobRepository.queue({ name: JobName.SidecarWrite, data: { id } });
    }
  }

  async getAssetEdits(auth: AuthDto, id: string): Promise<AssetEditsResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const edits = await this.assetEditRepository.getAll(id);

    return {
      assetId: id,
      edits,
    };
  }

  async editAsset(auth: AuthDto, id: string, dto: AssetEditsCreateDto): Promise<AssetEditsResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetEditCreate, ids: [id] });

    const asset = await this.assetRepository.getForEdit(id);
    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    if (asset.type !== AssetType.Image) {
      throw new BadRequestException('Only images can be edited');
    }

    // Live photos: edit operates on the still part. The motion video stays
    // linked to the asset; users who want a clean still use the dedicated
    // "Remove motion video" action.

    if (isPanorama(asset)) {
      throw new BadRequestException('Editing panorama images is not supported');
    }

    if (asset.originalPath?.toLowerCase().endsWith('.gif')) {
      throw new BadRequestException('Editing GIF images is not supported');
    }

    if (asset.originalPath?.toLowerCase().endsWith('.svg')) {
      throw new BadRequestException('Editing SVG images is not supported');
    }

    // check that crop parameters will not go out of bounds
    const { width: assetWidth, height: assetHeight } = getDimensions(asset);

    if (!assetWidth || !assetHeight) {
      throw new BadRequestException('Asset dimensions are not available for editing');
    }

    const edits = dto.edits as AssetEditActionItem[];
    const crop = edits.find((e) => e.action === AssetEditAction.Crop);
    if (crop) {
      if (edits[0].action !== AssetEditAction.Crop) {
        throw new BadRequestException('Crop action must be the first edit action');
      }

      // check that crop parameters will not go out of bounds
      const { width: assetWidth, height: assetHeight } = getDimensions(asset);

      if (!assetWidth || !assetHeight) {
        throw new BadRequestException('Asset dimensions are not available for editing');
      }

      const { x, y, width, height } = crop.parameters;
      if (x + width > assetWidth || y + height > assetHeight) {
        throw new BadRequestException('Crop parameters are out of bounds');
      }
    }

    const newEdits = await this.assetEditRepository.replaceAll(id, edits);
    await this.jobRepository.queue({ name: JobName.AssetEditThumbnailGeneration, data: { id } });

    // Return the asset and its applied edits
    return {
      assetId: id,
      edits: newEdits,
    };
  }

  // Resolve the lens-correction profile (camera + lens + focal length →
  // radial distortion coefficients) for an asset. The web editor calls this
  // once when the editor opens so it can populate the Lens Correction
  // sub-section's gear caption AND feed the same coefficients into the
  // live-preview shader AND the save payload (LensCorrectionParameters).
  async getLensProfile(auth: AuthDto, id: string): Promise<AssetLensProfileResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });

    const asset = await this.assetRepository.getById(id, { exifInfo: true });
    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    const exif = asset.exifInfo;
    const resolved = resolveLensProfile({
      lensModel: exif?.lensModel ?? null,
      focalLength: exif?.focalLength ?? null,
    });

    return {
      cameraMake: exif?.make ?? null,
      cameraModel: exif?.model ?? null,
      lensModel: exif?.lensModel ?? null,
      focalLength: exif?.focalLength ?? null,
      displayName: resolved.displayName,
      hasProfile: resolved.hasProfile,
      k1: resolved.k1,
      k2: resolved.k2,
      k3: resolved.k3,
    };
  }

  // Run YOLO + SlimSAM on an asset and return one mask per detected subject
  // (plus a "background = NOT union" mask). The web editor calls this from
  // the Masks → Auto Subject button; each returned mask drops straight into
  // a new BrushMask record on the client so the user can refine with the
  // existing brush +/- tool.
  async detectAssetSubjects(auth: AuthDto, id: string): Promise<AssetSubjectDetectionResponseDto> {
    // Same permission as editAsset — running detection is the prep step for
    // creating a destructive edit.
    await this.requireAccess({ auth, permission: Permission.AssetEditCreate, ids: [id] });

    const asset = await this.assetRepository.getById(id, { files: true });
    if (!asset) {
      throw new BadRequestException('Asset not found');
    }
    if (asset.type !== AssetType.Image) {
      throw new BadRequestException('Subject detection is only supported on images');
    }

    // Prefer the FullSize derivative (always a web-readable JPEG/PNG even when
    // the original is RAW). Fall back to originalPath for assets that don't
    // have a derivative yet — Sharp can read those if they're already JPEG/PNG.
    const { fullsizeFile } = getAssetFiles(asset.files ?? []);
    const imagePath = fullsizeFile?.path ?? asset.originalPath;
    if (!imagePath) {
      throw new BadRequestException('Asset has no readable image file');
    }

    const result = await detectSubjects(imagePath);

    return {
      subjects: result.subjects.map((s) => ({
        id: s.id,
        className: s.className,
        role: s.role as unknown as SubjectRole, // string-enum values match
        confidence: s.confidence,
        maskDataUrl: s.maskDataUrl,
      })),
      backgroundMaskDataUrl: result.backgroundMaskDataUrl,
    };
  }

  // Interactive SAM segmentation from a user-drawn bounding box. The web
  // editor's Smart-Subject draw mode sends the box on pointerup; the
  // returned mask drops straight into a new BrushMask record.
  async segmentAssetFromBox(auth: AuthDto, id: string, dto: AssetSegmentFromBoxDto): Promise<AssetSegmentResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetEditCreate, ids: [id] });

    if (dto.x1 <= dto.x0 || dto.y1 <= dto.y0) {
      throw new BadRequestException('Box must satisfy x1 > x0 and y1 > y0');
    }

    const asset = await this.assetRepository.getById(id, { files: true });
    if (!asset) {
      throw new BadRequestException('Asset not found');
    }
    if (asset.type !== AssetType.Image) {
      throw new BadRequestException('Segmentation is only supported on images');
    }

    const { fullsizeFile } = getAssetFiles(asset.files ?? []);
    const imagePath = fullsizeFile?.path ?? asset.originalPath;
    if (!imagePath) {
      throw new BadRequestException('Asset has no readable image file');
    }

    return segmentFromBox(imagePath, { x0: dto.x0, y0: dto.y0, x1: dto.x1, y1: dto.y1 });
  }

  async removeAssetEdits(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetEditDelete, ids: [id] });

    const asset = await this.assetRepository.getById(id);
    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    await this.assetEditRepository.replaceAll(id, []);
    await this.jobRepository.queue({ name: JobName.AssetEditThumbnailGeneration, data: { id } });
  }
}
