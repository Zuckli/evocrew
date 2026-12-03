import { z } from 'zod';
import { digestSchema, evidenceRefSchema, idSchema, timestampSchema } from './common.js';
import { assetTransferStateSchema } from './lifecycle.js';

/**
 * C-DATA · 资产契约（CONTRACTS.md §3.2、§3.3、§7.2）。
 *
 * 固定版本，不接受 latest 作依赖；只有已验真 + 已 PM 登记可交付。
 */
export const validationLevelSchema = z.enum(['V1', 'V2', 'V3', 'V4']);
export type ValidationLevel = z.infer<typeof validationLevelSchema>;

/** 资产种类由宿主/适配器限制，纯字符串但长度有界。 */
export const assetKindSchema = z.string().min(1).max(100);
export type AssetKind = z.infer<typeof assetKindSchema>;

export const assetAvailabilitySchema = z.enum(['available', 'missing', 'quarantined', 'tombstoned']);
export type AssetAvailability = z.infer<typeof assetAvailabilitySchema>;

/** AssetRef 是依赖/恢复可引用的最小固定资产标识。 */
export const assetRefSchema = z
  .object({
    asset_id: idSchema,
    version: idSchema,
    digest: digestSchema,
    object_version: idSchema,
  })
  .strict();
export type AssetRef = z.infer<typeof assetRefSchema>;

export const assetRegistrationSchema = z
  .object({
    state: z.enum(['pending', 'confirmed', 'conflict']),
    pm_receipt_id: idSchema.nullable(),
  })
  .strict();
export type AssetRegistration = z.infer<typeof assetRegistrationSchema>;

export const assetVersionViewSchema = z
  .object({
    asset_id: idSchema,
    version: idSchema,
    digest: digestSchema,
    object_version: idSchema,
    project_id: idSchema,
    name: z.string().min(1).max(500),
    kind: assetKindSchema,
    byte_length: z.number().int().nonnegative(),
    content_type: z.string().min(1).max(300).nullable(),
    validation: validationLevelSchema,
    validation_evidence: z.array(evidenceRefSchema).max(100),
    registration: assetRegistrationSchema,
    availability: assetAvailabilitySchema,
    retention_until: timestampSchema.nullable(),
    producer_attempt: idSchema.nullable(),
    source_refs: z.array(evidenceRefSchema).max(100),
    created_at: timestampSchema,
  })
  .strict();
export type AssetVersionView = z.infer<typeof assetVersionViewSchema>;

export const uploadIntentRequestSchema = z
  .object({
    client_upload_id: idSchema,
    asset_id: idSchema.nullable(),
    name: z.string().min(1).max(500),
    kind: assetKindSchema,
    expected_byte_length: z.number().int().nonnegative(),
    expected_sha256: digestSchema,
    content_type: z.string().min(1).max(300),
    validation_target: validationLevelSchema,
  })
  .strict();
export type UploadIntentRequest = z.infer<typeof uploadIntentRequestSchema>;

export const uploadMultipartPartSchema = z
  .object({ part_number: z.number().int().min(1), byte_length: z.number().int().nonnegative() })
  .strict();

export const uploadIntentResponseSchema = z
  .object({
    intent_id: idSchema,
    asset_id: idSchema,
    version: idSchema,
    object_key: z.string().min(1).max(2000),
    expires_at: timestampSchema,
    upload: z
      .object({
        method: z.enum(['PUT', 'POST']),
        url: z.string().min(1).max(4000),
        headers: z.record(z.string(), z.string().max(2000)),
        /** 短期分批凭证；键/版本由宿主分配。 */
        multipart: z
          .object({ upload_id: idSchema, parts: z.array(uploadMultipartPartSchema).max(10000) })
          .strict()
          .nullable(),
      })
      .strict(),
  })
  .strict();
export type UploadIntentResponse = z.infer<typeof uploadIntentResponseSchema>;

export const uploadCompleteRequestSchema = z
  .object({
    object_version: idSchema,
    byte_length: z.number().int().nonnegative(),
    sha256: digestSchema,
    parts: z
      .array(
        z.object({ part_number: z.number().int().min(1), etag: idSchema, byte_length: z.number().int().nonnegative() }).strict(),
      )
      .max(10000)
      .optional(),
  })
  .strict();
export type UploadCompleteRequest = z.infer<typeof uploadCompleteRequestSchema>;

/** complete 只表示 `uploaded_unverified`；校验者重新读对象元数据/字节。 */
export const uploadCompleteResponseSchema = z
  .object({
    transfer_id: idSchema,
    state: z.literal('uploaded_unverified'),
    status_url: z.string().min(1).max(2000),
  })
  .strict();
export type UploadCompleteResponse = z.infer<typeof uploadCompleteResponseSchema>;

export const assetTransferViewSchema = z
  .object({
    transfer_id: idSchema,
    asset_id: idSchema,
    version: idSchema,
    state: assetTransferStateSchema,
    validation: validationLevelSchema.nullable(),
    verification: z
      .object({
        object_version: idSchema.nullable(),
        digest: digestSchema.nullable(),
        byte_length: z.number().int().nonnegative().nullable(),
        recorded_at: timestampSchema.nullable(),
      })
      .strict(),
    registration: assetRegistrationSchema,
    updated_at: timestampSchema,
  })
  .strict();
export type AssetTransferView = z.infer<typeof assetTransferViewSchema>;

/** 经验/资产共用的验证证据最小形状（PM 登记回执）。 */
export const validationReceiptRefSchema = z
  .object({
    receipt_id: idSchema,
    validation: validationLevelSchema,
    object_version: idSchema,
    observed_at: timestampSchema,
  })
  .strict();
export type ValidationReceiptRef = z.infer<typeof validationReceiptRefSchema>;

/** 资产列表查询（只返回已登记可用固定版本）。 */
export const assetListQuerySchema = z
  .object({
    query: z.string().max(500).optional(),
    validation: validationLevelSchema.optional(),
    kind: assetKindSchema.optional(),
    cursor: idSchema.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type AssetListQuery = z.infer<typeof assetListQuerySchema>;
